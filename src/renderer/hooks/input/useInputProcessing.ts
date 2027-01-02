import { getAgentCommands } from '../../utils/agentCommands';
import { prepareProviderTranslationForSend } from '../../services/providerTranslation';
import { TranslationSendWaitError } from '../../../shared/maestro-lib/translation/send';
import { applyQueuedItemDispatchFailure } from '../../utils/executionQueue';
import { pendingTranslationSource } from '../../../shared/maestro-lib/translation/send';
import { typedFields, type TypedMark } from '../../../shared/typedWords';
import { useCallback, useLayoutEffect, useRef } from 'react';
import type {
	Session,
	SessionState,
	LogEntry,
	QueuedItem,
	CustomAICommand,
	BatchRunState,
	AITab,
	QueuedTurnSettings,
	StagedDesignPick,
} from '../../types';
import { isStationAttachmentPending } from '../../services/draftMessages';
import {
	getActiveTab,
	getBusyTabs,
	getTabDisplayName,
	isAwaitingComeHome,
	settleAgentStateFromTabs,
	settleTabThinkingState,
} from '../../utils/tabHelpers';
import { prepareMaestroSystemPrompt } from '../../utils/spawnHelpers';
import { generateId } from '../../utils/ids';
import { broadcastUserInput } from '../../services/userInputBroadcast';
import {
	captureQueuedTurnSettings,
	codifyQueuedTurnSettings,
	projectTabProvider,
	resolveTabProvider,
	withCommandTurnLevels,
} from '../../utils/providerTabSessions';
import { queuedCyberAccessProgram } from '../../../shared/queuedTurnSettings';
import { routeQueuedAutoItem, settleAutoTurn, turnSpawnSettings } from '../../services/autoTurn';
import type { AutoRouteStamp } from '../../../shared/autoTurn';
import { buildQueuedMessageItem, sendQueuedItemNow } from '../../services/queuedPrompt';
import {
	deriveConversationTitle,
	isArchivedConversation,
	isConversationSession,
	isDefaultConversationName,
} from '../../utils/studioThreads';
import { resolveTabPermissionMode } from '../../../shared/agentMetadata';
import { isExpectedBridgeError } from '../../../shared/bridgeError';
import { isPairedStationSession } from '../../../shared/executionTarget';
import { captureException } from '../../utils/sentry';
import { filterYoloArgs } from '../../utils/agentArgs';
import { hasCapabilityCached } from '../agent/useAgentCapabilities';
import { isLimitPausedSession } from '../agent/useAutoResumeCoordinator';
import { useAgentStore } from '../../stores/agentStore';
import { stripShellCommandEscape, type ComposerCommandMode } from '../../utils/shellCommandInput';
import { dispatchShellCommand } from '../../services/shellCommand';
import { requestAiCommand } from '../../services/aiCommand';
import { getStagedDesignPicks, removeStagedDesignPicks } from '../../services/stagedDesignPicks';
import { expandDesignPicks, withoutDesignPickPageText } from '../../utils/designModePicker';
import {
	requestTabAutoNameForMessage,
	requestWizardTabAutoNameForMessage,
} from '../../services/tabAutoNaming';
import { getAiCommandEntry } from '../../stores/aiCommandStore';
import { askSideQuestion } from '../../services/sideQuestion';
import { parseSideQuestion } from '../../../shared/sideQuestion';
import { parseMaestroBuiltinCommand } from '../../../shared/maestroBuiltinCommands';
import { gitService } from '../../services/git';
import {
	queuedMentionFields,
	withMentionTurnNotes,
	type CrossAgentMentionDispatch,
	type CrossAgentMentionPlan,
} from '../../services/crossAgentMentions';
import {
	dropConsultHold,
	hasConsultHoldForTab,
	hasRunnableQueueItem,
	hasWorkAheadOfNewMessage,
} from '../../utils/executionQueue';
import { probeSessionAiProcesses } from '../../services/process';
import { isAgentAlreadyRunningError } from '../../../shared/processErrors';
import { hasPendingRetry, noteDirectDispatch } from '../../stores/retryStore';
import { isQueueHeldForQuit } from '../../stores/quitWhenIdleStore';
import { resolveForceParallel, useSettingsStore } from '../../stores/settingsStore';
import { crewDraftForScope, useCrewStore } from '../../stores/crewStore';
import { prependCrewDraftPreamble } from '../../components/Crew/CrewSquadDraftPicker';
import {
	crewComposerDraftScopeKey,
	getCachedCrewWorkspaceHash,
	resolveCrewWorkspaceHash,
} from '../../utils/crewWorkspaceHash';
import { getSessionSshRemoteId, isSessionRemote } from '../../utils/sessionHelpers';
import { selectOmpRuntimeForTab, useOmpWorkbenchStore } from '../../stores/ompWorkbenchStore';
import { refreshTabFromExternalSession } from '../../services/ompSessionImporter';
import {
	useSessionStore,
	getActiveSession,
	getSessionById,
	mapSessionTab,
	updateAiTab,
	updateSessionWith,
	restorePendingMergedContext,
	restorePendingProviderHandoff,
} from '../../stores/sessionStore';
import { logger } from '../../utils/logger';
import { requestWebBridgeReconcile } from '../../services/webBridgeReconcile';
import { isBridgeNotSentError } from '../../../shared/bridgeError';
import { steerHostedSentMessage, steerQueuedItemOrExplain } from '../../services/chatSteering';
import { isWebDesktop } from '../../utils/runtimeContext';
import { notifyToast } from '../../stores/notificationStore';
import { isThreadMoving } from '../../stores/threadMoveStore';
import { admitGrokNativeCommand, resolveWorkbenchCommand } from '../../slashCommands';
import { hostedTargetOf, hostingEnabled, sendHostedTurn } from '../../services/hostedTurns';
import { isStationPointer } from '../../../shared/maestro-lib/agents/lift-pointer';
import { inHostTabOrder, keepTurnForHost } from '../../services/hostedQueuedTurn';
import { hostedTabHoldsLine } from '../../utils/hostedTabLine';
import { originHostFields, sentFromFields } from '../../services/thisComputer';
import { takeTurnPrompt } from '../../services/turnPrompt';

let cachedImageOnlyPrompt: string = '';
let inputProcessingPromptsLoaded = false;

export async function loadInputProcessingPrompts(force = false): Promise<void> {
	if (inputProcessingPromptsLoaded && !force) return;

	const imageResult = await window.maestro.prompts.get('image-only-default');

	if (!imageResult.success) {
		throw new Error(`Failed to load image-only-default prompt: ${imageResult.error}`);
	}
	cachedImageOnlyPrompt = imageResult.content!;
	inputProcessingPromptsLoaded = true;
	// Update the exported binding so consumers see the loaded value
	DEFAULT_IMAGE_ONLY_PROMPT = cachedImageOnlyPrompt;
}

function getImageOnlyPrompt(): string {
	return cachedImageOnlyPrompt;
}

/**
 * Default prompt used when user sends only an image without text.
 * Uses `let` so the binding updates after loadInputProcessingPrompts() populates the cache.
 */
export let DEFAULT_IMAGE_ONLY_PROMPT: string = getImageOnlyPrompt();

/**
 * Composer submits waiting on a process-ownership probe or host round-trip,
 * keyed `${sessionId}:${tabId}`, so duplicate Enters within that window are
 * ignored by content while a newly typed message still queues behind the first.
 */
const composerSubmitsInFlight = new Map<string, ComposerSubmit[]>();

interface ComposerSubmit {
	text: string;
	images: string[];
}

function isRepeatComposerSubmit(
	key: string,
	submit: ComposerSubmit,
	hasDesignPicks: boolean
): boolean {
	if (hasDesignPicks) return false;
	return (composerSubmitsInFlight.get(key) ?? []).some(
		(prior) =>
			(!submit.text.trim() || submit.text === prior.text) &&
			(submit.images === prior.images || (submit.images.length === 0 && prior.images.length === 0))
	);
}

function holdComposerSubmit(key: string, submit: ComposerSubmit): () => void {
	composerSubmitsInFlight.set(key, [...(composerSubmitsInFlight.get(key) ?? []), submit]);
	return () => {
		const remaining = (composerSubmitsInFlight.get(key) ?? []).filter((entry) => entry !== submit);
		if (remaining.length > 0) composerSubmitsInFlight.set(key, remaining);
		else composerSubmitsInFlight.delete(key);
	};
}

/**
 * Whether a hosted agent's send runs locally (`/wizard` or an active wizard)
 * instead of being forwarded to its Federation host.
 */
export function hostedSendRunsHere(
	text: string,
	opts: {
		toolType: Session['toolType'];
		isWizardActive: boolean;
		handles: { wizard: boolean };
	}
): boolean {
	if (opts.isWizardActive) return true;
	const builtin = parseMaestroBuiltinCommand(text, opts.toolType);
	return builtin?.name === '/wizard' && opts.handles.wizard;
}

/** Find a user custom AI command or agent-advertised prompt command (never for Grok). */
function findPromptCommand(
	baseCommand: string,
	customAICommands: readonly CustomAICommand[],
	session: Pick<Session, 'toolType' | 'agentCommands'>
): Pick<CustomAICommand, 'command' | 'description' | 'prompt' | 'tier' | 'effort'> | undefined {
	const custom = customAICommands.find((cmd) => cmd.command === baseCommand);
	if (custom) return custom;
	if (session.toolType === 'grok') return undefined;
	const advertised = session.agentCommands?.find(
		(cmd) => cmd.command === baseCommand && cmd.prompt
	);
	return advertised
		? {
				command: advertised.command,
				description: advertised.description,
				prompt: advertised.prompt!,
			}
		: undefined;
}

/** Whether a composer send names its tab from `text` (messages and unrecognized slash text). */
export function composerSendNamesTab(
	text: string,
	customAICommands: readonly CustomAICommand[],
	session: Pick<Session, 'toolType' | 'agentCommands'>
): boolean {
	const command = text.trim();
	if (!command.startsWith('/')) return true;
	if (parseMaestroBuiltinCommand(command, session.toolType)) return false;
	if (session.toolType === 'grok') return false;
	const baseCommand = command.split(/\s/, 1)[0];
	return !findPromptCommand(baseCommand, customAICommands, session);
}

/** Append `typed` to composer recall history (trimmed, deduplicated against newest entry). */
function withRecallEntry(
	history: readonly string[] | undefined,
	typed: string,
	maxLength?: number
): string[] {
	const text = typed.trim();
	if (!text) return (history as string[] | undefined) ?? [];
	if (history && history[history.length - 1] === text) return history as string[];
	const base =
		maxLength !== undefined && history && history.length >= maxLength
			? history.slice(-(maxLength - 1))
			: (history ?? []);
	return [...base, text];
}

function appendUniqueHistory(history: readonly string[] | undefined, entry: string): string[] {
	return Array.from(new Set([...(history || []), entry])).slice(-50);
}

function getEffectiveTerminalCwd(session: Session): string {
	return isSessionRemote(session)
		? session.remoteCwd || session.sessionSshRemoteConfig?.workingDirOverride || session.cwd
		: session.shellCwd || session.cwd;
}

function notifyMessageNotSubmitted(message: string): void {
	notifyToast({
		color: 'yellow',
		title: 'Message not submitted',
		message,
		dismissible: true,
		skipCustomNotification: true,
		skipOsNotification: true,
	});
}

function expandPicksForSend(
	designPicks: readonly StagedDesignPick[],
	text: string,
	images: string[]
): {
	text: string;
	images: string[];
	pageText: string[];
} {
	if (designPicks.length === 0) return { text, images, pageText: [] };
	const expanded = expandDesignPicks(designPicks, text);
	return {
		text: expanded.text,
		images: expanded.images.length > 0 ? [...images, ...expanded.images] : images,
		pageText: expanded.pageText,
	};
}

/** Whether a pending quit queues this send. An explicit Force Send runs anyway. */
function quitHoldsSend(forceSend: boolean | undefined): boolean {
	return isQueueHeldForQuit() && !(forceSend && resolveForceParallel(forceSend));
}

/** Sending to an archived conversation restores it. Its queue never drains while archived. */
function unarchived(session: Session): Partial<Session> {
	return isArchivedConversation(session) ? { archivedAt: undefined } : {};
}

function isAutoRunReadOnlyMode(batchState: BatchRunState, forceParallel: boolean): boolean {
	return batchState.isRunning && !batchState.worktreeActive && !forceParallel;
}

function createSystemErrorLog(prefix: string, error: unknown): LogEntry {
	return {
		id: generateId(),
		timestamp: Date.now(),
		source: 'system',
		text: `Error: ${prefix} - ${(error as Error).message}`,
	};
}

/** Handle OMP Workbench interactive slash commands when `encoreFeatures.ompWorkbench` is on. */
function tryHandleWorkbenchSlashCommand(
	commandText: string,
	activeSession: Session,
	targetTab: AITab | undefined,
	clearComposerText: () => void
): boolean {
	if (useSettingsStore.getState().encoreFeatures.ompWorkbench !== true) return false;
	const workbench = resolveWorkbenchCommand(commandText, activeSession);
	if (!workbench) return false;
	const wb = useOmpWorkbenchStore.getState();

	if (workbench === '/bgjobs') {
		clearComposerText();
		wb.setBgJobsOpen(true, 'jobs');
		return true;
	}
	if (workbench === '/import-sessions') {
		clearComposerText();
		wb.setImportSessionsOpen(true);
		return true;
	}
	if (workbench === '/sync') {
		clearComposerText();
		const currentTab = getActiveTab(activeSession);
		if (currentTab?.id) {
			void refreshTabFromExternalSession(activeSession.id, currentTab.id);
		}
		return true;
	}
	if (workbench === '/tree') {
		clearComposerText();
		wb.setTreeModalOpen(true);
		return true;
	}
	if (workbench === '/stack') {
		clearComposerText();
		wb.setStackPopoverOpen(true);
		return true;
	}
	if (workbench === '/compact') {
		const runtime = selectOmpRuntimeForTab(wb.sessions, activeSession.id, targetTab?.id);
		if (runtime?.warm) {
			clearComposerText();
			void wb.compactSession(runtime.sessionId, targetTab?.id);
			return true;
		}
	}
	return false;
}

interface TerminalCwdResolution {
	newShellCwd: string;
	newRemoteCwd: string | undefined;
	cwdChanged: boolean;
	remoteCwdChanged: boolean;
}

/**
 * Resolve `cd` directory changes in terminal mode (local or SSH).
 * Returns synchronously for bare `cd` and non-`cd` commands so back-to-back
 * submissions commit updated CWD without yielding a microtask; returns a
 * Promise only when `cd <path>` needs `fs.readDir` verification.
 */
function resolveTerminalCwdChange(
	session: Session,
	trimmedInput: string
): TerminalCwdResolution | Promise<TerminalCwdResolution> {
	const remote = isSessionRemote(session);
	let newShellCwd = session.shellCwd || session.cwd;
	let newRemoteCwd = session.remoteCwd;
	let cwdChanged = false;
	let remoteCwdChanged = false;

	const basePath = remote
		? session.sessionSshRemoteConfig?.workingDirOverride || session.cwd
		: session.cwd;

	if (trimmedInput === 'cd') {
		if (remote) {
			remoteCwdChanged = true;
			newRemoteCwd = basePath;
		} else {
			cwdChanged = true;
			newShellCwd = session.cwd;
		}
		return { newShellCwd, newRemoteCwd, cwdChanged, remoteCwdChanged };
	}

	const cdMatch = trimmedInput.match(/^cd\s+(.+)$/);
	if (!cdMatch) {
		return { newShellCwd, newRemoteCwd, cwdChanged, remoteCwdChanged };
	}

	const currentCwd = getEffectiveTerminalCwd(session);
	const targetPath = cdMatch[1].trim().replace(/^['"]|['"]$/g, '');
	let candidatePath: string;

	if (targetPath === '~' || targetPath.startsWith('~/')) {
		candidatePath =
			targetPath === '~'
				? basePath
				: basePath + (basePath.endsWith('/') ? '' : '/') + targetPath.slice(2);
	} else if (targetPath.startsWith('/')) {
		candidatePath = targetPath;
	} else if (targetPath === '..') {
		const parts = currentCwd.split('/').filter(Boolean);
		parts.pop();
		candidatePath = '/' + parts.join('/');
	} else if (targetPath.startsWith('../')) {
		const parts = currentCwd.split('/').filter(Boolean);
		const upCount = targetPath.split('/').filter((p) => p === '..').length;
		for (let i = 0; i < upCount; i++) parts.pop();
		const remainingPath = targetPath
			.split('/')
			.filter((p) => p !== '..')
			.join('/');
		candidatePath = '/' + [...parts, ...remainingPath.split('/').filter(Boolean)].join('/');
	} else {
		candidatePath = currentCwd + (currentCwd.endsWith('/') ? '' : '/') + targetPath;
	}

	return window.maestro.fs.readDir(candidatePath, getSessionSshRemoteId(session)).then(
		() => {
			if (remote) {
				return {
					newShellCwd,
					newRemoteCwd: candidatePath,
					cwdChanged: false,
					remoteCwdChanged: true,
				};
			}
			return {
				newShellCwd: candidatePath,
				newRemoteCwd,
				cwdChanged: true,
				remoteCwdChanged: false,
			};
		},
		() => ({ newShellCwd, newRemoteCwd, cwdChanged: false, remoteCwdChanged: false })
	);
}

/**
 * Dependencies for the useInputProcessing hook.
 */
export interface UseInputProcessingDeps {
	/**
	 * Current active session. When omitted, processInput resolves the live
	 * session via sessionsRef / getState at submit time (preferred for App so
	 * streaming does not require a React-subscribed Session). Pass null to mean
	 * "no session" (tests).
	 */
	activeSession?: Session | null;
	/** Active session ID (may be different from activeSession.id during transitions) */
	activeSessionId: string;
	/**
	 * Session state setter. Callers still pass this (App wiring, tests). Send-path
	 * writes go through updateSessionWith / updateAiTab so a mock setter is not
	 * the source of truth.
	 */
	setSessions: React.Dispatch<React.SetStateAction<Session[]>>;
	/** Read the current input value at call time (non-reactive; reads the store) */
	getInputValue: () => string;
	/**
	 * Which rung of the bang ladder the AI composer is on, read at call time for
	 * the same reason as getInputValue (no stale closure). Defaults to `'off'`
	 * when omitted, so a caller that doesn't know about the mode can never
	 * accidentally route a message into a shell.
	 */
	isCommandMode?: () => ComposerCommandMode;
	/** Input value setter */
	setInputValue: (value: string) => void;
	/** Staged images for the current message */
	stagedImages: string[];
	/** Staged images setter */
	setStagedImages: (images: string[] | ((prev: string[]) => string[])) => void;
	/** Reference to the input textarea element */
	inputRef: React.RefObject<HTMLTextAreaElement | null>;
	/** Custom AI commands configured by the user */
	customAICommands: CustomAICommand[];
	/** Slash command menu open state setter */
	setSlashCommandOpen: (open: boolean) => void;
	/**
	 * Sync AI input value to session state (for persistence). Optionally pinned
	 * to a specific session/tab; defaults to the active session's active tab,
	 * which is correct for every send path here (they all run synchronously on
	 * the tab being sent from).
	 */
	syncAiInputToSession: (value: string, target?: { sessionId: string; tabId?: string }) => void;
	/** Sync terminal input value to session state (for persistence) */
	syncTerminalInputToSession: (value: string) => void;
	/** Whether the active session is in AI mode */
	isAiMode: boolean;
	/** Reference to sessions array (for avoiding stale closures) */
	sessionsRef: React.MutableRefObject<Session[]>;
	/** Get batch state for a session */
	getBatchState: (sessionId: string) => BatchState;
	/** Active batch run state (may differ from session's batch state) */
	activeBatchRunState: BatchState;
	/** Ref to processQueuedItem function (defined later in component, accessed via ref to avoid stale closure) */
	processQueuedItemRef: React.MutableRefObject<
		((sessionId: string, item: QueuedItem) => Promise<void>) | null
	>;
	/** Flush any pending batched session updates (ensures AI output is flushed before user message appears) */
	flushBatchedUpdates?: () => void;
	/** Handler for the /history built-in command (requests synopsis and saves to history) */
	onHistoryCommand?: () => Promise<void>;
	/** Handler for the /wizard built-in command (starts the inline wizard for Auto Run documents) */
	onWizardCommand?: (args: string) => void;
	/** Handler for sending messages to the wizard (when wizard is active) */
	onWizardSendMessage?: (content: string, images?: string[]) => Promise<void>;
	/** Whether the wizard is currently active for the active tab */
	isWizardActive?: boolean;
	/** Handler for the /skills built-in command (lists Claude Code skills) */
	onSkillsCommand?: () => Promise<void>;
	/** Conductor profile (user's About Me from settings) */
	conductorProfile?: string;
	/**
	 * Cross-agent `@mention` resolution (Phase 03). Called at user-submit time
	 * for a regular AI message; resolves any `@target` mentions WITHOUT sending
	 * anything. Returns `null` when the message mentions no other agent. Only
	 * invoked for direct input-box submits (not queued replays / force-sends).
	 *
	 * `suppressLocal` on the returned plan means the source agent's own send must
	 * be SUPPRESSED: the message leads with an `@agent` mention (addressed only at
	 * the consulted agents), or asks for the consult to run FIRST (the source
	 * agent answers when the consult hold releases). Either way the caller
	 * records the user's bubble without dispatching locally.
	 */
	onPlanCrossAgentMentions?: (
		message: string,
		sourceSession: Session,
		sourceTabId: string
	) => CrossAgentMentionPlan | null;
	/**
	 * Fire the consults for a plan. Called only when this message is dispatching
	 * NOW. A message that goes to the execution queue instead carries
	 * `crossAgentMention` and is consulted at dequeue time
	 * (`agentStore.processQueuedItem`), so the mentioned agent is not pulled in
	 * ahead of the message that mentions it.
	 */
	onDispatchCrossAgentMentions?: (
		plan: CrossAgentMentionPlan,
		message: string,
		sourceSession: Session,
		sourceTabId: string,
		images?: string[]
	) => CrossAgentMentionDispatch | void;
}

/**
 * @deprecated Use BatchRunState from '../types' directly. This alias is kept for backwards compatibility.
 */
export type BatchState = BatchRunState;

/**
 * Return type for useInputProcessing hook.
 */
/** Optional pins for deferred sends (replay / recovery) so a late timeout cannot retarget. */
export type ProcessInputOptions = {
	/** A message that failed, going to the AI tab it failed in, whatever is open now. */
	resend?: boolean;
	/** The mark of the message that is sent again. A text without one is nobody's words. */
	typed?: TypedMark;
	/** Automatic context sends must retain their origin instead of inheriting a composer click. */
	querySource?: QueuedItem['querySource'];
	forceParallel?: boolean;
	/**
	 * Steer Running Turn: when this send lands in the queue, hand it straight to
	 * the turn already running on its tab. A send that dispatches immediately has
	 * no turn to steer and is an ordinary send.
	 */
	steer?: boolean;
	/**
	 * Queue Held: always queue this send, paused, even when the agent is idle. It
	 * waits on the queue card until the user resumes it (the Send menu's Queue
	 * Held row). Never dispatches on its own.
	 */
	hold?: boolean;
	images?: string[];
	/** Prefer this agent over the live activeSessionId when the callback runs. */
	sessionId?: string;
	/** Prefer this AI tab over the session's current activeTabId. */
	tabId?: string;
	/** Frozen ownership for a deferred recovery send. */
	turnSettings?: QueuedTurnSettings;
	/** Explicit Crew directive supplied by non-composer callers (e.g. recovery or replay). */
	crewContext?: string | null;
};

export interface UseInputProcessingReturn {
	/** Process the current input (send message or execute command) */
	processInput: (overrideInputValue?: string, options?: ProcessInputOptions) => Promise<void>;
	/** Ref to processInput for use in callbacks that need latest version */
	processInputRef: React.MutableRefObject<
		((overrideInputValue?: string, options?: ProcessInputOptions) => Promise<void>) | null
	>;
}

/**
 * Hook for processing user input (messages and commands).
 *
 * Handles:
 * - Slash command detection and execution (custom AI commands)
 * - Message queuing when AI is busy
 * - Terminal mode cd command tracking
 * - Process spawning for batch mode (Claude Code)
 * - Broadcasting input to web clients
 *
 * @param deps - Hook dependencies
 * @returns Input processing function and ref
 */
export function useInputProcessing(deps: UseInputProcessingDeps): UseInputProcessingReturn {
	const {
		activeSession: activeSessionProp,
		activeSessionId,
		getInputValue,
		isCommandMode = () => 'off' as ComposerCommandMode,
		setInputValue,
		stagedImages,
		setStagedImages,
		inputRef,
		customAICommands,
		setSlashCommandOpen,
		syncAiInputToSession,
		syncTerminalInputToSession,
		isAiMode,
		sessionsRef,
		getBatchState,
		// Note: activeBatchRunState is in deps interface but not used - kept for API compatibility
		processQueuedItemRef,
		flushBatchedUpdates,
		onHistoryCommand,
		onWizardCommand,
		onWizardSendMessage,
		isWizardActive,
		onSkillsCommand,
		onPlanCrossAgentMentions,
		onDispatchCrossAgentMentions,
	} = deps;

	const stagedImagesRef = useRef(stagedImages);
	useLayoutEffect(() => {
		stagedImagesRef.current = stagedImages;
	}, [stagedImages]);

	// Ref for the processInput function so external code can access the latest version
	const processInputRef = useRef<
		((overrideInputValue?: string, options?: ProcessInputOptions) => Promise<void>) | null
	>(null);

	/**
	 * Process user input - handles slash commands, queuing, and message sending.
	 */
	const processInput = useCallback(
		async (overrideInputValue?: string, options?: ProcessInputOptions) => {
			const querySource = options?.querySource ?? 'user';
			// Flush any pending batched updates before processing user input
			// This ensures AI output appears before the user's new message
			flushBatchedUpdates?.();

			// Prefer an explicit pin (replay / recovery) over the live active id so a
			// deferred setTimeout cannot send into a different agent after a fast switch.
			const resolvedSessionId =
				options?.sessionId || activeSessionId || getActiveSession()?.id || '';

			// PERF: When activeSession is omitted, resolve at submit time via
			// sessionsRef / getState so callers need not pass a React-subscribed
			// Session (streaming would re-render App). Explicit null means "no
			// session" (tests).
			const activeSession =
				activeSessionProp !== undefined
					? activeSessionProp
					: ((resolvedSessionId
							? sessionsRef.current.find((s) => s.id === resolvedSessionId)
							: undefined) ?? getActiveSession());

			if (
				activeSession?.inputMode === 'ai' &&
				isStationPointer(activeSession.liftedTo) &&
				!hostingEnabled()
			) {
				notifyToast({
					flashWhenToastsOff: true,
					color: 'red',
					title: 'Message not sent',
					message: 'Enable hosted agents to send to this linked Federation station.',
				});
				return;
			}

			if (options?.tabId && !activeSession?.aiTabs.some((tab) => tab.id === options.tabId)) return;

			if (activeSession && isThreadMoving(activeSession.id)) {
				notifyToast({
					flashWhenToastsOff: true,
					color: 'yellow',
					title: 'Message not sent yet',
					message:
						'This thread is moving to its own worktree. Your message stays here: send it when the move is done.',
				});
				return;
			}

			// Pin the target tab before any async work. The user can switch tabs while
			// process reconciliation or agent configuration is in flight, but this send
			// must keep using the tab that owned the submitted input.
			const targetTabId = activeSession
				? (options?.tabId ?? getActiveTab(activeSession)?.id)
				: undefined;
			const resolveTargetTab = (session: Session) =>
				targetTabId ? session.aiTabs.find((tab) => tab.id === targetTabId) : getActiveTab(session);

			const submittedSettings =
				options?.turnSettings ??
				(activeSession
					? captureQueuedTurnSettings(resolveTargetTab(activeSession), activeSession)
					: undefined);
			const submittedProvider = submittedSettings?.provider;

			const syncTarget = activeSession
				? {
						sessionId: activeSession.id,
						tabId: resolveTargetTab(activeSession)?.id,
					}
				: undefined;

			// `let` because command mode's escape (`\!foo`) is unwrapped in place
			// below once we know we're in AI mode.
			// A submit straight from the composer (Enter, the send button), as
			// opposed to a replay, recovery, macro, or followup that hands its own
			// text in. Only a composer submit consumes the composer: the others never
			// read the draft, so its text, staged images, and command mode stay put.
			const isComposerSubmit = overrideInputValue === undefined;
			if (
				isComposerSubmit &&
				activeSession?.inputMode === 'ai' &&
				isCommandMode() === 'off' &&
				targetTabId &&
				isStationAttachmentPending(targetTabId)
			) {
				notifyToast({
					color: 'yellow',
					title: 'Station attachment pending',
					message: 'Wait for the file reference to appear before sending.',
					flashWhenToastsOff: true,
				});
				return;
			}
			// A macro or a transfer sends text that nobody typed for this chat just now. A message
			// that is sent again keeps the words it had, and gets none it had not.
			const typedOf = (text: string): string | undefined => {
				if (isComposerSubmit) return querySource === 'user' ? text : undefined;
				return options?.typed === true ? text : options?.typed;
			};
			const inputValueAtSubmit = overrideInputValue ?? getInputValue();
			let effectiveInputValue = inputValueAtSubmit;
			// When the caller passes explicit images (e.g. a replayed message's
			// attachments), use those instead of the active tab's stagedImages. This
			// avoids the stale-closure race when the caller does setStagedImages() right
			// before invoking processInput(), and prevents wiping the user's draft. A
			// send that is not from the composer never borrows the draft's images.
			// `let` because Design Mode chips add their screenshots below.
			let effectiveImages = options?.images ?? (isComposerSubmit ? stagedImages : []);
			const usingOverrideImages = options?.images !== undefined;
			// Capture the Crew squad directive at submit time (before any readiness wait or
			// async queue checks) ONLY when this submit comes from the active composer AND the
			// active draft belongs to the target workspace. Non-composer callers (recovery,
			// replay, macros, auto-sends) never consume the live composer draft; they may pass
			// explicit `options.crewContext`.
			const crewFeatureEnabled =
				activeSession?.inputMode === 'ai' &&
				useSettingsStore.getState().encoreFeatures.crew === true;
			const liveActiveSessionId = activeSessionId || getActiveSession()?.id || '';
			const targetsActiveComposerSession =
				!options?.sessionId || options.sessionId === liveActiveSessionId;
			const liveActiveTabId = activeSession ? getActiveTab(activeSession)?.id : undefined;
			const targetsActiveComposerTab = !options?.tabId || options.tabId === liveActiveTabId;
			const ownsComposerCrewDraft =
				isComposerSubmit &&
				querySource === 'user' &&
				targetsActiveComposerSession &&
				targetsActiveComposerTab;

			const capturedCrewCandidate: {
				preamble: string;
				workspaceHash: string;
				scopeKey?: string;
			} | null = (() => {
				if (!crewFeatureEnabled || !activeSession) return null;
				if (options?.crewContext !== undefined) {
					const explicit = options.crewContext?.trim() || null;
					return explicit ? { preamble: explicit, workspaceHash: '' } : null;
				}
				if (!ownsComposerCrewDraft) return null;
				const scopeKey = crewComposerDraftScopeKey(activeSession);
				const liveDraft = crewDraftForScope(useCrewStore.getState(), scopeKey);
				const draftPreamble = liveDraft?.preamble?.trim() || null;
				if (!draftPreamble) return null;
				return {
					preamble: draftPreamble,
					workspaceHash: liveDraft?.workspaceHash?.trim() || '',
					scopeKey,
				};
			})();

			// Re-verify the Crew draft against the target session's live cwd at dispatch time
			// (after any readiness probe). Re-resolve via IPC on cache miss instead of falling back
			// to a mismatched lexical hash for symlinked checkouts (I21 & O13).
			const resolveVerifiedCrewDraftPreamble = async (
				sessionToVerify: Session | null | undefined
			): Promise<string | null> => {
				if (!capturedCrewCandidate || !sessionToVerify) return null;
				if (useSettingsStore.getState().encoreFeatures.crew !== true) return null;
				if (sessionToVerify.inputMode !== 'ai') return null;
				if (
					capturedCrewCandidate.scopeKey &&
					crewComposerDraftScopeKey(sessionToVerify) !== capturedCrewCandidate.scopeKey
				)
					return null;
				if (!capturedCrewCandidate.workspaceHash) return capturedCrewCandidate.preamble;
				const targetWorkspacePath = sessionToVerify.cwd || sessionToVerify.projectRoot || null;
				if (!targetWorkspacePath) return null;
				const targetIsRemote = isSessionRemote(sessionToVerify);
				let resolvedTargetHash = getCachedCrewWorkspaceHash(targetWorkspacePath, {
					isRemote: targetIsRemote,
				});
				if (!resolvedTargetHash) {
					try {
						resolvedTargetHash = await resolveCrewWorkspaceHash(targetWorkspacePath, {
							isRemote: targetIsRemote,
						});
					} catch {
						return null;
					}
				}
				return resolvedTargetHash && resolvedTargetHash === capturedCrewCandidate.workspaceHash
					? capturedCrewCandidate.preamble
					: null;
			};
			const capturedCrewDraftPreamble = capturedCrewCandidate
				? await resolveVerifiedCrewDraftPreamble(activeSession)
				: null;
			/**
			 * Clear, on the tab a submit came from, only the draft fields that are still the ones it
			 * sent: text typed or images staged since belong to the next message. For a composer that
			 * now shows another agent or tab, whose draft was flushed to the tab it came from.
			 */
			const clearSubmittedDraftOnTab = (
				sessionId: string,
				tabId: string | undefined,
				images: readonly string[]
			) => {
				if (!tabId) return;
				updateAiTab(sessionId, tabId, (tab) => {
					const clearText = tab.inputValue === inputValueAtSubmit;
					const staged = tab.stagedImages ?? [];
					const clearImages =
						!usingOverrideImages &&
						staged.length === images.length &&
						staged.every((image, index) => image === images[index]);
					if (!clearText && !clearImages) return tab;
					return {
						...tab,
						...(clearText ? { inputValue: '' } : {}),
						...(clearImages ? { stagedImages: [] } : {}),
					};
				});
			};
			// Design Mode chips staged on the tab this submit sends from. Like the
			// staged images, only a composer submit in AI mode takes them, and not
			// when the caller hands in attachments of its own. Read from the live
			// store: the first of two quick Enters takes them synchronously, and the
			// second must find them gone, not still in a render-time snapshot.
			const designPicks: StagedDesignPick[] =
				activeSession &&
				targetTabId &&
				isComposerSubmit &&
				!usingOverrideImages &&
				activeSession.inputMode === 'ai'
					? getStagedDesignPicks(activeSession.id, targetTabId)
					: [];
			// Takes the chips this submit expanded off their tab, wherever the
			// staged images are cleared. By id, so a chip staged after the read
			// above stays for the next message.
			const clearSentDesignPicks = () => {
				if (designPicks.length === 0 || !activeSession || !targetTabId) return;
				removeStagedDesignPicks(
					activeSession.id,
					targetTabId,
					designPicks.map((pick) => pick.id)
				);
			};
			// Clears the draft text after a slash command or command-mode run. A no-op
			// for a send that did not come from the composer, because that text was
			// never in it.
			const clearComposerText = () => {
				if (!isComposerSubmit) return;
				setInputValue('');
				setSlashCommandOpen(false);
				syncAiInputToSession('', syncTarget);
				if (inputRef.current) inputRef.current.style.height = 'auto';
			};
			if (options?.forceParallel) {
				logger.info('[ForcedParallel] processInput called:', undefined, {
					hasActiveSession: !!activeSession,
					inputValue: effectiveInputValue.substring(0, 50),
					inputMode: activeSession?.inputMode,
					sessionState: activeSession?.state,
				});
			}
			// Chips alone are a message: they expand into text at send.
			if (
				!activeSession ||
				(!effectiveInputValue.trim() && effectiveImages.length === 0 && designPicks.length === 0)
			) {
				if (options?.forceParallel) {
					logger.info('[ForcedParallel] Early return: no session or empty input');
				}
				return;
			}

			if (options?.tabId && !resolveTargetTab(activeSession)) {
				notifyMessageNotSubmitted('The selected AI tab no longer exists. Your draft was kept.');
				return;
			}

			// Command mode (`!` / `!!`): bypasses the agent entirely (composer submits only).
			const composerMode: ComposerCommandMode =
				activeSession.inputMode === 'ai' && isComposerSubmit ? isCommandMode() : 'off';
			if (composerMode !== 'off' && !isWizardActive) {
				const commandText = effectiveInputValue.trim();
				if (!commandText) return;

				const targetTab = getActiveTab(activeSession);
				if (!targetTab) {
					logger.error('[processInput] Command mode: no active tab to render output into');
					return;
				}

				clearComposerText();

				if (composerMode === 'ai') {
					if (!getAiCommandEntry(activeSession.id, targetTab.id)) {
						requestAiCommand({
							session: activeSession,
							tabId: targetTab.id,
							request: commandText,
						}).catch((error) => {
							logger.error('[processInput] AI command request failed:', undefined, error);
						});
					}
					return;
				}

				dispatchShellCommand({
					session: activeSession,
					tabId: targetTab.id,
					command: commandText,
				}).catch((error) => {
					logger.error('[processInput] Command mode run failed:', undefined, error);
				});
				return;
			}

			// Built-in /btw side question (AI mode, Claude Code only, runs even while busy).
			const sideQuestion =
				activeSession.inputMode === 'ai'
					? parseSideQuestion(stripShellCommandEscape(effectiveInputValue))
					: null;
			if (sideQuestion !== null && activeSession.toolType === 'claude-code' && !isWizardActive) {
				const targetTab = resolveTargetTab(activeSession);
				if (targetTab) {
					clearComposerText();
					void askSideQuestion({
						session: activeSession,
						tabId: targetTab.id,
						question: sideQuestion,
					});
					return;
				}
			}

			// Hosted agent turns route to the Federation host unless handled locally
			// (wizard, cross-agent @mentions, or an existing local line for this tab).
			const hostedMessageMentions = (): boolean => {
				if (overrideInputValue !== undefined || !onPlanCrossAgentMentions) return false;
				const typed = stripShellCommandEscape(effectiveInputValue);
				if (typed.trim().startsWith('/')) return false;
				const expanded = designPicks.length > 0 ? expandDesignPicks(designPicks, typed) : null;
				const planText = expanded
					? withoutDesignPickPageText(expanded.text, expanded.pageText)
					: typed;
				const tabId = resolveTargetTab(activeSession)?.id || activeSession.activeTabId;
				return onPlanCrossAgentMentions(planText, activeSession, tabId) !== null;
			};
			const hostedTabHasLocalLine = (): boolean => {
				const tabId = resolveTargetTab(activeSession)?.id || activeSession.activeTabId;
				return (
					hostedTabHoldsLine(activeSession.id, tabId) ||
					(activeSession.executionQueue ?? []).some(
						(item) => item.tabId === tabId && !item.hostQueued
					)
				);
			};
			if (
				activeSession.inputMode === 'ai' &&
				hostedTargetOf(activeSession) &&
				!hostedSendRunsHere(stripShellCommandEscape(effectiveInputValue), {
					toolType: activeSession.toolType,
					isWizardActive: !!isWizardActive,
					handles: { wizard: !!onWizardCommand },
				}) &&
				!hostedMessageMentions() &&
				!hostedTabHasLocalLine()
			) {
				const text = stripShellCommandEscape(effectiveInputValue);
				const { text: hostedText, images: hostedImages } = expandPicksForSend(
					designPicks,
					text,
					effectiveImages
				);

				const hostedKey = `${activeSession.id}:${targetTabId ?? ''}`;
				const hostedSubmit = { text, images: effectiveImages };
				if (
					isComposerSubmit &&
					isRepeatComposerSubmit(hostedKey, hostedSubmit, designPicks.length > 0)
				) {
					logger.info(
						'[processInput] Ignoring a repeat composer submit while the first is in flight'
					);
					return;
				}
				const releaseSubmit = isComposerSubmit
					? holdComposerSubmit(hostedKey, hostedSubmit)
					: undefined;
				let receipt = null as Awaited<ReturnType<typeof sendHostedTurn>>;
				let kept = false as boolean;
				const hostedTab = activeSession.aiTabs.find((tab) => tab.id === targetTabId);
				const keepForHost = (message: string) => {
					if (!hostedTab || options?.hold === true) return false;
					const item: QueuedItem = {
						...buildQueuedMessageItem({
							session: activeSession,
							tab: hostedTab,
							text: hostedText,
							images: hostedImages,
							planMentions: false,
						}),
						...(capturedCrewDraftPreamble ? { agentContext: capturedCrewDraftPreamble } : {}),
					};
					return keepTurnForHost(activeSession.id, item, message);
				};
				try {
					await inHostTabOrder(hostedKey, async () => {
						if (hostedTab && hasPendingRetry(activeSession.id, hostedTab.id)) {
							kept = keepForHost(
								'An earlier message on this tab is waiting for the host to come back.'
							);
							if (!kept) {
								notifyToast({
									color: 'red',
									title: 'Message not sent',
									message:
										'An earlier message on this tab is waiting for the host to come back. Nothing was sent.',
								});
							}
							return;
						}
						let unavailable: string | undefined;
						receipt = await sendHostedTurn(activeSession, targetTabId, hostedText, hostedImages, {
							held: options?.hold === true,
							...(capturedCrewDraftPreamble ? { agentContext: capturedCrewDraftPreamble } : {}),
							...(composerSendNamesTab(text, customAICommands, activeSession)
								? { nameFrom: { text: text.trim() ? text : hostedText } }
								: {}),
							onHostUnavailable: (message) => {
								unavailable = message;
							},
						});
						if (!receipt && unavailable !== undefined) {
							kept = keepForHost(unavailable);
							if (!kept && (!hostedTab || options?.hold === true)) {
								notifyToast({ color: 'red', title: 'Message not sent', message: unavailable });
							}
						}
					});
				} finally {
					releaseSubmit?.();
				}
				if (options?.steer && receipt?.status === 'queued' && targetTabId) {
					void steerHostedSentMessage(activeSession, targetTabId, receipt.itemId);
				}
				if ((receipt || kept) && isComposerSubmit) {
					clearSentDesignPicks();
					const selected = getActiveSession();
					if (selected?.id === activeSession.id && getActiveTab(selected)?.id === targetTabId) {
						if (getInputValue() === inputValueAtSubmit) {
							setInputValue('');
							syncAiInputToSession('', syncTarget);
							if (inputRef.current) inputRef.current.style.height = 'auto';
						}
						if (!usingOverrideImages && stagedImagesRef.current === effectiveImages) {
							setStagedImages([]);
						}
					} else {
						clearSubmittedDraftOnTab(activeSession.id, targetTabId, effectiveImages);
					}
				}
				// The host has the message again, so its failure is over. The mirror learns so only later.
				if (receipt && options?.resend) {
					useAgentStore.getState().clearAgentError(activeSession.id, targetTabId);
				}
				if (receipt || kept) {
					updateSessionWith(activeSession.id, (s) => {
						const aiCommandHistory = withRecallEntry(s.aiCommandHistory, text);
						return aiCommandHistory.length === (s.aiCommandHistory?.length ?? 0)
							? s
							: { ...s, aiCommandHistory };
					});
				}
				return;
			}

			if (activeSession.inputMode === 'ai') {
				effectiveInputValue = stripShellCommandEscape(effectiveInputValue);
			}

			// Handle slash commands (queued like regular messages when agent is busy)
			if (effectiveInputValue.trim().startsWith('/') && activeSession.inputMode !== 'terminal') {
				const commandText = effectiveInputValue.trim();

				if (commandText === '/history' && onHistoryCommand) {
					clearComposerText();
					onHistoryCommand().catch((error) => {
						logger.error('[processInput] /history command failed:', undefined, error);
					});
					return;
				}

				if ((commandText === '/wizard' || commandText.startsWith('/wizard ')) && onWizardCommand) {
					clearComposerText();
					onWizardCommand(commandText.slice('/wizard'.length).trim());
					return;
				}

				if (commandText === '/skills' && onSkillsCommand && submittedProvider! === 'claude-code') {
					clearComposerText();
					onSkillsCommand().catch((error) => {
						logger.error('[processInput] /skills command failed:', undefined, error);
					});
					return;
				}

				if (
					tryHandleWorkbenchSlashCommand(
						commandText,
						activeSession,
						resolveTargetTab(activeSession),
						clearComposerText
					)
				) {
					return;
				}

				const firstWhitespaceIndex = commandText.search(/\s/);
				const baseCommand =
					firstWhitespaceIndex === -1
						? commandText
						: commandText.substring(0, firstWhitespaceIndex);

				// The agent's advertised commands count only for the provider this send runs on.
				const matchingCustomCommand = findPromptCommand(baseCommand, customAICommands, {
					toolType: activeSession.toolType,
					agentCommands: getAgentCommands(
						activeSession,
						resolveTargetTab(activeSession),
						submittedProvider
					),
				});
				if (!matchingCustomCommand && activeSession.toolType === 'grok') {
					const admission = await admitGrokNativeCommand(
						activeSession,
						resolveTargetTab(activeSession),
						commandText,
						{ imageCount: effectiveImages.length }
					);
					if (admission.refusal) {
						if (targetTabId) {
							useSessionStore
								.getState()
								.addLogToTab(
									activeSession.id,
									{ source: 'error', text: admission.refusal },
									targetTabId
								);
						}
						return;
					}
				}
				const queuedCommand =
					matchingCustomCommand ??
					(activeSession.toolType === 'grok'
						? { command: baseCommand, description: 'Grok native command' }
						: undefined);
				if (queuedCommand) {
					const activeTab = resolveTargetTab(activeSession);
					if (!activeTab) {
						logger.error('[processInput] Custom command has no target AI tab');
						return;
					}

					// The command's own tier and effort, frozen with the rest of the send.
					const commandTurn = submittedSettings
						? withCommandTurnLevels(
								submittedSettings,
								activeSession.toolType,
								matchingCustomCommand
							)
						: undefined;
					if (commandTurn && 'refusal' in commandTurn) {
						useSessionStore
							.getState()
							.addLogToTab(
								activeSession.id,
								{ source: 'error', text: `${baseCommand}: ${commandTurn.refusal}` },
								activeTab.id
							);
						return;
					}
					const commandSettings = commandTurn?.settings ?? submittedSettings;
					for (const note of commandTurn?.notes ?? []) {
						logger.info(`[processInput] ${baseCommand} ${note}`);
					}
					for (const warning of commandTurn?.warnings ?? []) {
						logger.warn(`[processInput] ${baseCommand}: ${warning}`);
					}

					clearComposerText();

					const isAutoRunActive = getBatchState(activeSession.id).isRunning;
					const forceParallel = resolveForceParallel(options?.forceParallel);
					const tabIdForHolds = activeTab.id || activeSession.activeTabId;
					const quitHoldsQueue = quitHoldsSend(options?.forceParallel);
					const sessionIsIdle =
						!options?.hold &&
						!quitHoldsQueue &&
						!hasPendingRetry(activeSession.id, tabIdForHolds) &&
						!hostedTabHoldsLine(activeSession.id, tabIdForHolds) &&
						!isAwaitingComeHome(activeSession) &&
						(forceParallel
							? activeTab.state !== 'busy'
							: activeSession.state !== 'busy' && !isAutoRunActive);

					const queuedItem: QueuedItem = {
						...buildQueuedMessageItem({
							session: activeSession,
							tab: activeTab,
							text: commandText,
							images: effectiveImages,
							slashCommand: true,
							// Frozen at submit: the queue may drain after the user switched
							// model or provider, and this command runs under what was picked.
							turnSettings: commandSettings,
							typed: typedOf(commandText),
						}),
						querySource,
						commandDescription: queuedCommand.description,
						...(matchingCustomCommand && capturedCrewDraftPreamble
							? { agentContext: capturedCrewDraftPreamble }
							: {}),
						...(forceParallel && { forceParallel: true }),
						...(options?.hold && { paused: true }),
					};

					if (sessionIsIdle) {
						updateSessionWith(resolvedSessionId, (s) => {
							const now = Date.now();
							return {
								...s,
								state: 'busy' as SessionState,
								busySource: 'ai',
								thinkingStartTime: now,
								currentCycleTokens: 0,
								currentCycleBytes: 0,
								aiTabs: mapSessionTab(s.aiTabs, queuedItem.tabId, (tab) => ({
									...tab,
									state: 'busy' as const,
									thinkingStartTime: now,
									...codifyQueuedTurnSettings({ turnSettings: commandSettings }, tab, s),
								})),
								aiCommandHistory: appendUniqueHistory(s.aiCommandHistory, commandText),
							};
						});

						// 50ms delay allows React to flush the busy state before processQueuedItem runs.
						setTimeout(() => {
							processQueuedItemRef.current?.(resolvedSessionId, queuedItem).catch((err) => {
								logger.error(
									'[useInputProcessing] Immediate command dispatch failed, prompt queued',
									undefined,
									err
								);
							});
						}, 50);
					} else {
						updateSessionWith(resolvedSessionId, (s) => ({
							...s,
							...(quitHoldsQueue && unarchived(s)),
							executionQueue: [...s.executionQueue, queuedItem],
							aiCommandHistory: appendUniqueHistory(s.aiCommandHistory, commandText),
						}));
					}
					if (isComposerSubmit && !usingOverrideImages) setStagedImages([]);
					return;
				}
			}

			// The failed message was for the agent, whatever its agent shows now.
			const currentMode = options?.resend ? 'ai' : activeSession.inputMode;
			const typedText = effectiveInputValue;
			const typedImages = effectiveImages;
			const expandedPicks = expandPicksForSend(designPicks, typedText, typedImages);
			effectiveInputValue = expandedPicks.text;
			effectiveImages = expandedPicks.images;
			const designPickFields: Pick<QueuedItem, 'designPickPageText'> =
				expandedPicks.pageText.length > 0 ? { designPickPageText: expandedPicks.pageText } : {};
			const mentionPlanText =
				designPicks.length > 0
					? withoutDesignPickPageText(expandedPicks.text, expandedPicks.pageText)
					: typedText;
			const namingText = typedText.trim() ? typedText : effectiveInputValue;

			const inFlightKey = `${activeSession.id}:${targetTabId ?? ''}`;
			const submitted = { text: typedText, images: typedImages };
			if (
				currentMode === 'ai' &&
				isComposerSubmit &&
				isRepeatComposerSubmit(inFlightKey, submitted, designPicks.length > 0)
			) {
				logger.info(
					'[processInput] Ignoring a repeat composer submit while the first is in flight'
				);
				return;
			}

			let composerTaken = false;
			const clearComposer = () => {
				if (!isComposerSubmit) return;
				setInputValue('');
				if (!usingOverrideImages) setStagedImages([]);
				clearSentDesignPicks();
				syncAiInputToSession('', syncTarget);
				if (inputRef.current) inputRef.current.style.height = 'auto';
			};
			const canClearComposer = () => {
				if (!isWebDesktop() || currentMode !== 'ai') return true;
				const selected = getActiveSession();
				return (
					selected?.id === activeSession.id &&
					getActiveTab(selected)?.id === targetTabId &&
					getInputValue() === inputValueAtSubmit &&
					(usingOverrideImages || stagedImagesRef.current === submitted.images)
				);
			};
			const clearComposerUnlessTaken = () => {
				if (composerTaken) return;
				if (canClearComposer()) {
					clearComposer();
					return;
				}
				if (!isWebDesktop() || currentMode !== 'ai' || !isComposerSubmit) return;
				clearSubmittedDraftOnTab(activeSession.id, targetTabId, submitted.images);
			};
			const probeForSubmit = async (tabId: string | undefined) => {
				const releaseSubmit = isComposerSubmit
					? holdComposerSubmit(inFlightKey, submitted)
					: undefined;
				try {
					if (isComposerSubmit && !isWebDesktop()) {
						clearComposer();
						composerTaken = true;
					}
					const state = await probeSessionAiProcesses(activeSession.id, tabId);
					if (state.probeFailed && isWebDesktop()) {
						notifyMessageNotSubmitted(
							'Could not verify the host connection. Your draft was kept; reconnect and review host state before sending again.'
						);
						requestWebBridgeReconcile();
						return null;
					}
					return state;
				} finally {
					releaseSubmit?.();
				}
			};

			// Wizard mode routes messages to onWizardSendMessage instead of the AI queue.
			if (currentMode === 'ai' && !options?.resend && isWizardActive && onWizardSendMessage) {
				if (typedText.trim().startsWith('/') && !typedText.trim().startsWith('/wizard')) {
					logger.info(
						'[processInput] Ignoring slash command in wizard mode:',
						undefined,
						typedText.trim()
					);
					return;
				}

				const imagesToSend = effectiveImages.length > 0 ? [...effectiveImages] : undefined;
				const wizardTab = getActiveTab(activeSession);
				if (wizardTab) {
					requestWizardTabAutoNameForMessage(activeSession, wizardTab, namingText);
				}

				clearComposer();
				onWizardSendMessage(effectiveInputValue, imagesToSend).catch((error) => {
					logger.error('[processInput] Wizard message failed:', undefined, error);
				});
				return;
			}

			// Automatic tab naming runs ahead of the queue branch so queued first messages still get named.
			const activeTabForNaming = resolveTargetTab(activeSession);
			if (currentMode === 'ai' && activeTabForNaming) {
				requestTabAutoNameForMessage(activeSession, activeTabForNaming.id, namingText);
			}

			// Resolve cross-agent @mentions once on direct composer submits; dispatch waits until turn runs.
			const mentionSourceTabId = resolveTargetTab(activeSession)?.id || activeSession.activeTabId;
			const crossAgentMentionPlan =
				currentMode === 'ai' && overrideInputValue === undefined && onPlanCrossAgentMentions
					? onPlanCrossAgentMentions(mentionPlanText, activeSession, mentionSourceTabId)
					: null;

			const buildBaseQueuedItem = (
				tabId: string,
				extras: Partial<QueuedItem> = {}
			): QueuedItem => ({
				id: generateId(),
				timestamp: Date.now(),
				tabId,
				type: 'message',
				querySource,
				text: effectiveInputValue,
				images: [...effectiveImages],
				...typedFields(typedOf(typedText), effectiveInputValue),
				...originHostFields(),
				...designPickFields,
				...queuedMentionFields(crossAgentMentionPlan),
				...extras,
			});

			if (crossAgentMentionPlan?.suppressLocal) {
				const sourceTab = resolveTargetTab(activeSession);
				const mentionProbe = await probeForSubmit(mentionSourceTabId);
				if (!mentionProbe) return;
				const liveMentionSession = getSessionById(activeSession.id) ?? activeSession;
				const connectionHold = liveMentionSession.executionQueue.some(
					(item) => item.waitingForConnection
				);
				const quitHoldsQueue = quitHoldsSend(options?.forceParallel);
				if (
					options?.hold ||
					quitHoldsQueue ||
					mentionProbe.probeFailed ||
					mentionProbe.anyActive ||
					hasWorkAheadOfNewMessage(liveMentionSession, {
						autoRunActive: getBatchState(activeSession.id).isRunning,
					})
				) {
					const activeTab = resolveTargetTab(liveMentionSession);
					const mentionQueuedItem = buildBaseQueuedItem(
						activeTab?.id || activeSession.activeTabId,
						{
							tabName:
								activeTab?.name ||
								(activeTab?.agentSessionId
									? activeTab.agentSessionId.split('-')[0].toUpperCase()
									: 'New'),
							readOnlyMode: activeTab?.readOnlyMode === true,
							crossAgentOnly: true,
							...(options?.hold && { paused: true }),
							...((mentionProbe.probeFailed || connectionHold) && {
								waitingForConnection: true,
							}),
						}
					);

					updateSessionWith(resolvedSessionId, (s) => ({
						...s,
						...(quitHoldsQueue && unarchived(s)),
						aiCommandHistory: withRecallEntry(s.aiCommandHistory, typedText, 50),
						executionQueue: [...s.executionQueue, mentionQueuedItem],
					}));
					if (options?.steer) {
						void steerQueuedItemOrExplain(resolvedSessionId, mentionQueuedItem.id);
					}

					clearComposerUnlessTaken();
					if (mentionProbe.probeFailed) {
						requestWebBridgeReconcile();
					}
					return;
				}

				onDispatchCrossAgentMentions?.(
					crossAgentMentionPlan,
					effectiveInputValue,
					activeSession,
					mentionSourceTabId,
					effectiveImages
				);
				const mentionOnlyEntry = {
					id: generateId(),
					timestamp: Date.now(),
					source: 'user' as const,
					text: effectiveInputValue,
					images: [...effectiveImages],
					...typedFields(typedOf(typedText), effectiveInputValue),
					...sentFromFields(),
				} satisfies LogEntry;

				updateSessionWith(resolvedSessionId, (s) => {
					const tab = resolveTargetTab(s);
					if (!tab) return s;
					return {
						...s,
						aiCommandHistory: withRecallEntry(s.aiCommandHistory, typedText, 50),
						aiTabs: mapSessionTab(s.aiTabs, tab.id, (t) => ({
							...t,
							logs: [...t.logs, mentionOnlyEntry],
						})),
					};
				});

				broadcastUserInput(
					{
						sessionId: activeSession.id,
						tabId: sourceTab?.id,
						inputMode: 'ai',
						entry: mentionOnlyEntry,
					},
					'[processInput] Failed to broadcast mention-only user input:'
				);

				clearComposerUnlessTaken();
				return;
			}

			// Queue decision for AI mode.
			if (currentMode === 'ai') {
				const activeTab = resolveTargetTab(activeSession);
				const isReadOnlyMode = activeTab?.readOnlyMode === true;

				const processState = await probeForSubmit(activeTab?.id);
				if (!processState) return;
				if (processState.probeFailed) {
					logger.warn(
						'[processInput] Failed to reconcile active processes before queue decision; holding the message for bridge recovery'
					);
				}
				const sameTabProcessActive = !processState.probeFailed && processState.targetTabActive;
				const anySessionAiProcessActive = !processState.probeFailed && processState.anyActive;
				const activeProcessStartTime = processState.earliestStartTime;

				// Re-read the live store after the probe await so concurrent sends see prior busy writes.
				const liveSession = getSessionById(activeSession.id) ?? activeSession;
				const liveTab = resolveTargetTab(liveSession) ?? activeTab;
				const connectionHold = liveSession.executionQueue.some((item) => item.waitingForConnection);
				const queuedWorkAhead = hasRunnableQueueItem(liveSession.executionQueue);
				const comingHome = isAwaitingComeHome(liveSession);

				const canWriteBypassQueue = (): boolean => {
					if (isReadOnlyMode || liveSession.state !== 'busy') return false;
					const busyTabs = getBusyTabs(liveSession, { includeOrphans: true });
					return (
						busyTabs.every((tab) => tab.readOnlyMode === true) &&
						liveSession.executionQueue.every((item) => item.readOnlyMode === true)
					);
				};

				const isAutoRunActive = getBatchState(activeSession.id).isRunning;
				const forceParallel = resolveForceParallel(options?.forceParallel);

				const processStateRequiresQueue =
					processState.probeFailed ||
					sameTabProcessActive ||
					(!forceParallel &&
						!isReadOnlyMode &&
						liveSession.state !== 'busy' &&
						anySessionAiProcessActive);

				const liveTabIdForHolds = liveTab?.id || liveSession.activeTabId;
				const retryHoldsTab = hasPendingRetry(liveSession.id, liveTabIdForHolds);
				const consultHoldsTab = hasConsultHoldForTab(liveSession.executionQueue, liveTabIdForHolds);
				const hostedTurn = !!hostedTargetOf(liveSession);
				// Maestro quits once the running turns end: a new turn would hold that up.
				const quitHoldsQueue = quitHoldsSend(options?.forceParallel);

				// A tab whose context must be translated first sends through the queue, whose
				// dispatch runs the translation gate and holds the message on a review.
				const translationPending =
					!!liveTab &&
					Boolean(
						pendingTranslationSource(
							liveSession,
							liveTab.id,
							resolveTabProvider(liveTab, liveSession)
						)
					);
				const mustWait =
					hostedTurn ||
					options?.hold ||
					quitHoldsQueue ||
					comingHome ||
					connectionHold ||
					retryHoldsTab ||
					consultHoldsTab ||
					processStateRequiresQueue ||
					(!forceParallel && queuedWorkAhead) ||
					(forceParallel
						? liveTab?.state === 'busy'
						: isReadOnlyMode
							? liveTab?.state === 'busy'
							: (liveSession.state === 'busy' && !canWriteBypassQueue()) || isAutoRunActive);
				const shouldQueue = mustWait || translationPending;
				// Queued for the translation gate alone, it would otherwise run now: the queue
				// dispatches it at once. Left to wait, a Force Send sat behind the head of the
				// queue as a card with no Force Send of its own.
				const sendThroughQueueNow = translationPending && !mustWait;

				logger.info('[processInput] Queue decision:', undefined, {
					sessionId: activeSession.id.substring(0, 8),
					sessionState: activeSession.state,
					tabState: activeTab?.state,
					isReadOnlyMode,
					isAutoRunActive,
					forceParallel,
					sameTabProcessActive,
					anySessionAiProcessActive,
					processStateRequiresQueue,
					connectionHold,
					comingHome,
					queuedWorkAhead,
					retryHoldsTab,
					consultHoldsTab,
					translationPending,
					quitHoldsQueue,
					shouldQueue,
					sendThroughQueueNow,
					queueLength: liveSession.executionQueue.length,
				});

				if (shouldQueue) {
					const verifiedQueuedCrewPreamble = capturedCrewCandidate
						? await resolveVerifiedCrewDraftPreamble(liveSession)
						: null;
					const queuedItem = buildBaseQueuedItem(liveTabIdForHolds, {
						tabName: liveTab ? getTabDisplayName(liveTab) : undefined,
						readOnlyMode: isReadOnlyMode,
						...(forceParallel && { forceParallel: true }),
						...(options?.hold && { paused: true }),
						...((processState.probeFailed || connectionHold) && {
							waitingForConnection: true,
						}),
						turnSettings: submittedSettings,
						...(verifiedQueuedCrewPreamble ? { agentContext: verifiedQueuedCrewPreamble } : {}),
					});

					updateSessionWith(resolvedSessionId, (s) => {
						const reconciledAiTabs = sameTabProcessActive
							? mapSessionTab(s.aiTabs, queuedItem.tabId, (tab) => ({
									...tab,
									state: 'busy' as const,
									thinkingStartTime: tab.thinkingStartTime || activeProcessStartTime || Date.now(),
								}))
							: s.aiTabs;
						return {
							...s,
							...(processStateRequiresQueue &&
								!processState.probeFailed && {
									// The live turn may be stopped on a question for the user.
									state: s.state === 'waiting_input' ? s.state : ('busy' as SessionState),
									busySource: 'ai' as const,
									thinkingStartTime: s.thinkingStartTime || activeProcessStartTime || Date.now(),
									aiTabs: reconciledAiTabs,
								}),
							...(quitHoldsQueue && unarchived(s)),
							executionQueue: [...s.executionQueue, queuedItem],
						};
					});
					// Clear non-limit error state so the queue can drain once the user sends again.
					if (liveSession.state === 'error' && !isLimitPausedSession(liveSession)) {
						useAgentStore.getState().clearAgentError(resolvedSessionId);
					}
					// A message queued on the Auto model is routed NOW, while it waits,
					// and the answer is written onto the item: what the router said is
					// part of what was frozen at send. A no-op on a named model.
					routeQueuedAutoItem(resolvedSessionId, queuedItem);
					if (options?.resend) {
						useAgentStore.getState().clearAgentError(resolvedSessionId, liveTabIdForHolds);
					}
					if (options?.steer) {
						void steerQueuedItemOrExplain(resolvedSessionId, queuedItem.id);
					} else if (sendThroughQueueNow) {
						sendQueuedItemNow(resolvedSessionId, queuedItem.id);
					}

					clearComposerUnlessTaken();
					if (processState.probeFailed) {
						requestWebBridgeReconcile();
					}
					return;
				}
			}

			const mentionDispatch =
				(crossAgentMentionPlan &&
					onDispatchCrossAgentMentions?.(
						crossAgentMentionPlan,
						effectiveInputValue,
						activeSession,
						mentionSourceTabId,
						effectiveImages
					)) ||
				undefined;

			const activeTabForEntry = currentMode === 'ai' ? resolveTargetTab(activeSession) : null;
			const isForceParallel = resolveForceParallel(options?.forceParallel);
			const isAutoRunReadOnly = isAutoRunReadOnlyMode(
				getBatchState(activeSession.id),
				isForceParallel
			);
			const isReadOnlyEntry = activeTabForEntry?.readOnlyMode === true || isAutoRunReadOnly;

			const newEntry = {
				id: generateId(),
				timestamp: Date.now(),
				source: 'user' as const,
				text: effectiveInputValue,
				images: [...effectiveImages],
				...typedFields(typedOf(typedText), effectiveInputValue),
				...sentFromFields(),
				...(isReadOnlyEntry && { readOnly: true }),
				...(isForceParallel && { forceParallel: true }),
			} satisfies LogEntry;

			const cwdResultOrPromise =
				currentMode === 'terminal'
					? resolveTerminalCwdChange(activeSession, effectiveInputValue.trim())
					: {
							newShellCwd: activeSession.shellCwd || activeSession.cwd,
							newRemoteCwd: activeSession.remoteCwd,
							cwdChanged: false,
							remoteCwdChanged: false,
						};
			const { newShellCwd, newRemoteCwd, cwdChanged, remoteCwdChanged } =
				cwdResultOrPromise instanceof Promise ? await cwdResultOrPromise : cwdResultOrPromise;

			updateSessionWith(resolvedSessionId, (s) => {
				const historyKey = currentMode === 'ai' ? 'aiCommandHistory' : 'shellCommandHistory';
				const newHistory = withRecallEntry(
					currentMode === 'ai' ? s.aiCommandHistory : s.shellCommandHistory,
					typedText
				);

				if (currentMode !== 'ai') {
					return {
						...s,
						// TODO: Remove shellLogs once terminal tabs migration is complete
						...(!s.terminalTabs?.length && { shellLogs: [...s.shellLogs, newEntry] }),
						state: 'busy',
						busySource: currentMode,
						shellCwd: newShellCwd,
						...(remoteCwdChanged && newRemoteCwd && { remoteCwd: newRemoteCwd }),
						[historyKey]: newHistory,
					};
				}

				const activeTab = resolveTargetTab(s);
				if (!activeTab) {
					logger.error(
						'[processInput] No active tab found - session has no aiTabs, this should not happen'
					);
					return s;
				}

				const now = Date.now();
				const isNewSession = !activeTab.agentSessionId;
				const updatedAiTabs = mapSessionTab(s.aiTabs, activeTab.id, (tab) => ({
					...tab,
					logs: [...tab.logs, newEntry],
					state: 'busy' as const,
					thinkingStartTime: now,
					...codifyQueuedTurnSettings({ turnSettings: submittedSettings }, tab, s),
					awaitingSessionId: isNewSession ? true : tab.awaitingSessionId,
					agentError: undefined,
				}));

				const autoConversationTitle =
					isConversationSession(s) && isDefaultConversationName(s.name)
						? deriveConversationTitle(
								effectiveInputValue,
								useSessionStore.getState().sessions,
								s.id
							)
						: null;

				return {
					...s,
					...(autoConversationTitle ? { name: autoConversationTitle } : {}),
					...unarchived(s),
					state: 'busy',
					busySource: currentMode,
					thinkingStartTime: now,
					currentCycleTokens: 0,
					shellCwd: newShellCwd,
					[historyKey]: newHistory,
					aiTabs: updatedAiTabs,
					agentError: undefined,
					agentErrorTabId: undefined,
					agentErrorPaused: false,
				};
			});

			if ((cwdChanged || remoteCwdChanged) && !isPairedStationSession(activeSession)) {
				(async () => {
					const cwdToCheck = remoteCwdChanged && newRemoteCwd ? newRemoteCwd : newShellCwd;
					const isGitRepo = await gitService.isRepo(
						cwdToCheck,
						getSessionSshRemoteId(activeSession)
					);
					updateSessionWith(resolvedSessionId, (s) => ({ ...s, isGitRepo }));
				})();
			}

			// Capture input value and images before clearing (needed for async batch mode spawn)
			// Seamlessly attach the submit-time Crew Squad Draft directive (invisible in composer & UI bubble)
			// without stripping user-authored text, and append nudge message if present.
			// Re-verify the Crew draft against the session's live cwd right at dispatch time
			// (after any readiness probe or async waits, I21 & O13).
			const liveSessionAtDispatch =
				sessionsRef.current.find((s) => s.id === resolvedSessionId) ?? activeSession;
			const crewDraftPreamble =
				currentMode === 'ai' && capturedCrewCandidate
					? await resolveVerifiedCrewDraftPreamble(liveSessionAtDispatch)
					: null;
			const rawInputHadText = effectiveInputValue.trim().length > 0;
			const promptWithCrew = crewDraftPreamble
				? prependCrewDraftPreamble(effectiveInputValue, crewDraftPreamble)
				: effectiveInputValue;
			const nudgeMessage = activeSession.nudgeMessage;
			const capturedInputValue =
				nudgeMessage && currentMode === 'ai'
					? `${promptWithCrew}\n\n---\n\n${nudgeMessage}`
					: promptWithCrew;
			const capturedImages = [...effectiveImages];

			broadcastUserInput(
				{
					sessionId: activeSession.id,
					tabId: activeTabForEntry?.id,
					inputMode: currentMode,
					entry: newEntry,
				},
				'[processInput] Failed to broadcast user input:'
			);
			void Promise.resolve(
				window.maestro.web.broadcastUserInput(activeSession.id, effectiveInputValue, currentMode)
			).catch((error) => {
				if (!isExpectedBridgeError(error)) {
					captureException(error, {
						extra: {
							operation: 'web:broadcastUserInput',
							sessionId: activeSession.id,
							mode: currentMode,
						},
					});
				}
			});

			if (currentMode === 'ai') {
				clearComposerUnlessTaken();
			} else if (isComposerSubmit) {
				setInputValue('');
				if (!usingOverrideImages) setStagedImages([]);
				syncTerminalInputToSession('');
				if (inputRef.current) inputRef.current.style.height = 'auto';
			}

			const targetPid = currentMode === 'ai' ? activeSession.aiPid : activeSession.terminalPid;
			const targetSessionId =
				currentMode === 'ai'
					? `${activeSession.id}-ai-${targetTabId || 'default'}`
					: `${activeSession.id}-terminal`;
			const isBatchModeAgent =
				currentMode === 'ai' && hasCapabilityCached(submittedProvider!, 'supportsBatchMode');

			if (isForceParallel) {
				logger.info('[ForcedParallel] Reached spawn path:', undefined, {
					targetSessionId,
					isBatchModeAgent,
					toolType: submittedProvider!,
				});
			}

			// `route` is what the model router answered for this send, once a turn
			// on the Auto model has been settled: a resend or a re-queue of the same
			// message carries the answer instead of asking again.
			const buildComposerQueuedItem = (
				tabId: string,
				tab: AITab | undefined,
				route?: AutoRouteStamp
			): QueuedItem =>
				buildBaseQueuedItem(tabId, {
					tabName: tab ? getTabDisplayName(tab) : undefined,
					readOnlyMode: isReadOnlyEntry,
					...(isForceParallel && { forceParallel: true }),
					turnSettings: { ...submittedSettings, ...(route ? { route } : {}) },
					...(crewDraftPreamble ? { agentContext: crewDraftPreamble } : {}),
				});

			const directQueuedItem = buildComposerQueuedItem(
				targetTabId || activeSession.activeTabId,
				activeTabForEntry ?? undefined
			);

			if (isBatchModeAgent) {
				(async () => {
					let claimedProviderHandoff: NonNullable<AITab['pendingProviderHandoff']> | undefined;
					// What the model router answered for this send, when it went out on
					// the Auto model. Outside the `try` so a collision re-queue keeps it.
					let sentRoute: AutoRouteStamp | undefined;
					let claimedMergedContext: string | undefined;
					try {
						const agent = await window.maestro.agents.get(submittedProvider!);
						if (!agent) throw new Error(`${submittedProvider!} agent not found`);

						// Read mutable session fields from the store, but keep the submitted tab
						// pinned and project it onto the provider this send runs on.
						await prepareProviderTranslationForSend(
							resolvedSessionId,
							directQueuedItem.tabId!,
							directQueuedItem.turnSettings!.provider!,
							{ entryId: newEntry.id }
						);
						const currentSession =
							getSessionById(resolvedSessionId) ??
							sessionsRef.current.find((s) => s.id === resolvedSessionId);
						const projected = currentSession
							? projectTabProvider(
									currentSession,
									resolveTargetTab(currentSession),
									directQueuedItem.turnSettings!.provider!
								)
							: undefined;
						const freshSession = projected?.agent;
						if (!freshSession) throw new Error('Session not found');
						const freshActiveTab = projected?.tab;
						if (!freshActiveTab) throw new Error('Target tab not found');

						const tabAgentSessionId = freshActiveTab.agentSessionId;
						if (
							!tabAgentSessionId &&
							freshActiveTab.logs &&
							(freshActiveTab.logs.length > 1 ||
								freshActiveTab.logs.some((l) => l.source !== 'user'))
						) {
							console.warn(
								'[InputProcessing] Spawning batch agent without agentSessionId for tab with existing logs',
								{
									tabId: freshActiveTab.id,
									logCount: freshActiveTab.logs.length,
									sessionId: resolvedSessionId,
								}
							);
						}

						const isReadOnly =
							isAutoRunReadOnlyMode(getBatchState(resolvedSessionId), isForceParallel) ||
							freshActiveTab.readOnlyMode === true ||
							freshActiveTab.permissionMode === 'readonly';
						const effectivePermissionMode = isReadOnly
							? 'readonly'
							: resolveTabPermissionMode(freshActiveTab);

						const baseArgs = agent.args ?? [];
						const spawnArgs = isReadOnly ? filterYoloArgs(baseArgs, agent) : [...baseArgs];

						const commandToUse = agent.path || agent.command;
						if (!commandToUse) {
							throw new Error(`${submittedProvider!} agent has no command configured`);
						}

						// If user sends only an image without text, inject the default image-only prompt.
						// Check emptiness against the raw user input BEFORE Crew context is attached.
						// Ensure prompts are loaded if an early send beats deferred prompt initialization.
						const hasImages = capturedImages.length > 0;
						const hasNoText = !rawInputHadText;
						if (hasImages && hasNoText && !DEFAULT_IMAGE_ONLY_PROMPT) {
							try {
								await loadInputProcessingPrompts();
							} catch {
								// Non-fatal: fall back to current value if prompt bridge is unavailable
							}
						}
						const messageText =
							hasImages && hasNoText ? DEFAULT_IMAGE_ONLY_PROMPT : effectiveInputValue;
						const handoffResult = takeTurnPrompt({
							sessionId: resolvedSessionId,
							tabId: freshActiveTab.id,
							toolType: freshSession.toolType,
							text: crewDraftPreamble
								? prependCrewDraftPreamble(messageText, crewDraftPreamble)
								: messageText,
							nudgeMessage: activeSession.nudgeMessage,
							newSessionMessage: freshSession.newSessionMessage,
							agentSessionId: tabAgentSessionId,
							readOnly: isReadOnly,
						});
						const effectivePrompt = withMentionTurnNotes(handoffResult.prompt, mentionDispatch);
						claimedProviderHandoff = handoffResult.claimed;
						claimedMergedContext = handoffResult.mergedContext;

						// A turn on the Auto model is settled here, beside the system
						// prompt: the tab took the turn with a pending stamp, and the
						// router's answer decides the model, effort and place this spawn
						// launches with. The router judges what the user sent, without the
						// notes added around it above. Null for a turn on a named model. A
						// tier target that cannot be used throws, into the catch below.
						const [appendSystemPrompt, autoLaunch] = await Promise.all([
							prepareMaestroSystemPrompt({
								session: freshSession,
								activeTabId: targetTabId,
							}),
							settleAutoTurn({
								sessionId: resolvedSessionId,
								tabId: freshActiveTab.id,
								prompt: hasImages && hasNoText ? DEFAULT_IMAGE_ONLY_PROMPT : effectiveInputValue,
							}),
						]);
						sentRoute = autoLaunch?.route;

						// Snapshot BEFORE spawn so Agent Resilience can resend if this turn fails.
						noteDirectDispatch(
							resolvedSessionId,
							buildComposerQueuedItem(freshActiveTab.id, freshActiveTab, sentRoute)
						);

						const spawnResult = await window.maestro.process.spawn({
							sessionId: targetSessionId,
							transcriptBoundaryId: newEntry.id,
							querySource,
							toolType: freshSession.toolType,
							cwd: freshSession.cwd,
							command: commandToUse,
							args: spawnArgs,
							prompt: effectivePrompt,
							images: hasImages ? capturedImages : undefined,
							appendSystemPrompt,
							agentSessionId: tabAgentSessionId ?? undefined,
							readOnlyMode: isReadOnly,
							permissionMode: effectivePermissionMode,
							sessionCustomPath: freshSession.customPath,
							sessionCustomArgs: freshSession.customArgs,
							sessionAdditionalDirectories: freshSession.additionalDirectories,
							sessionCustomEnvVars: freshSession.customEnvVars,
							...turnSpawnSettings(autoLaunch, {
								model: directQueuedItem.turnSettings?.model,
								effort: directQueuedItem.turnSettings?.effort,
								runOn: directQueuedItem.turnSettings?.runOn,
							}),
							sessionCyberAccessProgram: queuedCyberAccessProgram(
								directQueuedItem.turnSettings,
								freshSession.cyberAccessProgram
							),
							sessionCustomContextWindow: freshSession.customContextWindow,
							sessionSshRemoteConfig: freshSession.sessionSshRemoteConfig,
							codexTransport: freshSession.codexTransport,
						});
						if (spawnResult?.success === false) {
							throw new Error(spawnResult.error ?? 'Agent spawn was refused');
						}
					} catch (error) {
						if (targetTabId) {
							restorePendingProviderHandoff(resolvedSessionId, targetTabId, claimedProviderHandoff);
							restorePendingMergedContext(
								resolvedSessionId,
								targetTabId,
								claimedMergedContext,
								error
							);
						}
						if (error instanceof TranslationSendWaitError) {
							// It goes back in the queue, runnable: whatever it waits for sends it.
							const targetRunning = (
								await probeSessionAiProcesses(resolvedSessionId, directQueuedItem.tabId)
							).targetTabActive;
							updateSessionWith(resolvedSessionId, (s) => {
								const recovered = applyQueuedItemDispatchFailure(
									{
										...s,
										aiTabs: mapSessionTab(s.aiTabs, directQueuedItem.tabId, (tab) => ({
											...tab,
											logs: tab.logs.filter((log) => log.id !== newEntry.id),
										})),
									},
									directQueuedItem,
									{ collision: targetRunning }
								);
								return {
									...recovered,
									executionQueue: recovered.executionQueue.map((item) =>
										item.id === directQueuedItem.id ? { ...item, paused: false } : item
									),
								};
							});
							return;
						}
						if (isBridgeNotSentError(error)) {
							logger.info(
								'[processInput] Send not submitted while the bridge reconnects; queued until reconnected'
							);
							updateSessionWith(resolvedSessionId, (s) => {
								const heldTabId = targetTabId ?? s.activeTabId;
								const heldTab = s.aiTabs?.find((tab) => tab.id === heldTabId);
								const held: QueuedItem = {
									...buildComposerQueuedItem(heldTabId, heldTab, sentRoute),
									waitingForConnection: true,
								};
								return settleTabThinkingState(
									{
										...s,
										aiTabs: mapSessionTab(s.aiTabs, heldTabId, (tab) => ({
											...tab,
											logs: tab.logs.filter((log) => log.id !== newEntry.id),
										})),
										executionQueue: [...dropConsultHold(s.executionQueue, heldTabId), held],
									},
									heldTabId
								);
							});
							requestWebBridgeReconcile();
							return;
						}
						logger.error('Failed to spawn agent batch process:', undefined, error);
						const isSpawnCollision = isAgentAlreadyRunningError(error);
						const errorLog = createSystemErrorLog('Failed to spawn agent process', error);
						updateSessionWith(resolvedSessionId, (s) => {
							const errorTabId = targetTabId ?? s.activeTabId;
							const errorTab = s.aiTabs?.find((tab) => tab.id === errorTabId);
							const executionQueue = dropConsultHold(s.executionQueue, errorTabId);
							if (isSpawnCollision) {
								const requeued = buildComposerQueuedItem(errorTabId, errorTab, sentRoute);
								return { ...s, executionQueue: [...executionQueue, requeued] };
							}
							return settleTabThinkingState(
								{
									...s,
									aiTabs: mapSessionTab(s.aiTabs, errorTabId, (tab) => ({
										...tab,
										logs: [...tab.logs, errorLog],
									})),
									executionQueue,
								},
								errorTabId
							);
						});
					}
				})();
			} else if (currentMode === 'terminal') {
				if (capturedInputValue.trim() === 'clear') {
					updateSessionWith(resolvedSessionId, (s) => ({
						...settleAgentStateFromTabs(s),
						shellLogs: [],
					}));
					return;
				}

				window.maestro.process
					.runCommand({
						sessionId: activeSession.id,
						command: capturedInputValue,
						cwd: getEffectiveTerminalCwd(activeSession),
						sessionSshRemoteConfig: activeSession.sessionSshRemoteConfig,
					})
					.catch((error) => {
						logger.error('Failed to run command:', undefined, error);
						const errorLog = createSystemErrorLog('Failed to run command', error);
						updateSessionWith(resolvedSessionId, (s) => ({
							...settleAgentStateFromTabs(s),
							// TODO: Remove shellLogs once terminal tabs migration is complete
							...(!s.terminalTabs?.length && {
								shellLogs: [...s.shellLogs, errorLog],
							}),
						}));
					});
			} else if (targetPid > 0) {
				window.maestro.process.write(targetSessionId, capturedInputValue).catch((error) => {
					logger.error('Failed to write to process:', undefined, error);
					const errorLog = createSystemErrorLog('Failed to write to process', error);
					updateSessionWith(resolvedSessionId, (s) =>
						settleTabThinkingState(
							{
								...s,
								aiTabs: mapSessionTab(s.aiTabs, s.activeTabId, (tab) => ({
									...tab,
									logs: [...tab.logs, errorLog],
								})),
							},
							s.activeTabId
						)
					);
				});
			}
		},
		[
			activeSessionProp,
			activeSessionId,
			getInputValue,
			isCommandMode,
			stagedImages,
			customAICommands,
			setInputValue,
			setStagedImages,
			setSlashCommandOpen,
			syncAiInputToSession,
			syncTerminalInputToSession,
			isAiMode,
			inputRef,
			sessionsRef,
			getBatchState,
			processQueuedItemRef,
			flushBatchedUpdates,
			onHistoryCommand,
			onWizardCommand,
			onPlanCrossAgentMentions,
			onDispatchCrossAgentMentions,
			isWizardActive,
		]
	);

	// Update ref for external access
	processInputRef.current = processInput;

	return {
		processInput,
		processInputRef,
	};
}
