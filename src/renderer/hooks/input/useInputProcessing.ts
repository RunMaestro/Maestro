import { useCallback, useLayoutEffect, useRef } from 'react';
import type {
	Session,
	SessionState,
	LogEntry,
	QueuedItem,
	CustomAICommand,
	BatchRunState,
	AITab,
	StagedDesignPick,
} from '../../types';
import {
	getActiveTab,
	getBusyTabs,
	getTabDisplayName,
	isAwaitingComeHome,
	settleAgentStateFromTabs,
	settleTabThinkingState,
} from '../../utils/tabHelpers';
import { prepareMaestroSystemPrompt } from '../../utils/spawnHelpers';
import { generateId, getInputBroadcastOriginId } from '../../utils/ids';
import { captureQueuedTurnSettings, codifyTurnSettings } from '../../utils/providerTabSessions';
import { buildQueuedMessageItem } from '../../services/queuedPrompt';
import { prependNewSessionMessageOnFirstTurn } from '../../../shared/newSessionMessage';
import {
	deriveConversationTitle,
	isArchivedConversation,
	isConversationSession,
	isDefaultConversationName,
} from '../../utils/studioThreads';
import { resolveTabPermissionMode } from '../../../shared/agentMetadata';
import { isExpectedBridgeError } from '../../../shared/bridgeError';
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
	requestWizardTabAutoName,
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
import { resolveForceParallel, useSettingsStore } from '../../stores/settingsStore';
import { useCrewStore } from '../../stores/crewStore';
import { prependCrewDraftPreamble } from '../../components/Crew/CrewSquadDraftPicker';
import {
	getCachedCrewWorkspaceHash,
	resolveCrewWorkspaceHash,
} from '../../utils/crewWorkspaceHash';
import { isSessionRemote } from '../../utils/sessionHelpers';
import { selectOmpRuntimeForTab, useOmpWorkbenchStore } from '../../stores/ompWorkbenchStore';
import { refreshTabFromExternalSession } from '../../services/ompSessionImporter';
import {
	useSessionStore,
	getActiveSession,
	getSessionById,
	updateAiTab,
	updateSessionWith,
	restorePendingProviderHandoff,
	takePendingMergedContext,
	takePendingProviderHandoff,
} from '../../stores/sessionStore';
import { logger } from '../../utils/logger';
import { requestWebBridgeReconcile } from '../../services/webBridgeReconcile';
import { isBridgeNotSentError } from '../../../shared/bridgeError';
import { steerHostedSentMessage, steerQueuedItemOrExplain } from '../../services/chatSteering';
import { isWebDesktop } from '../../utils/runtimeContext';
import { notifyToast } from '../../stores/notificationStore';
import { admitGrokNativeCommand, resolveWorkbenchCommand } from '../../slashCommands';
import { hostedTargetOf, hostingEnabled, sendHostedTurn } from '../../services/hostedTurns';
import { isStationPointer } from '../../../shared/maestro-lib/agents/lift-pointer';
import { inHostTabOrder, keepTurnForHost } from '../../services/hostedQueuedTurn';
import { hostedTabHoldsLine } from '../../utils/hostedTabLine';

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
 * Composer submits still waiting on their process-ownership probe, keyed
 * `${sessionId}:${tabId}`, holding what each one took out of the composer. The
 * probe is a bridge round trip (135ms in the field, up to its deadline on a
 * stalled socket), and a second Enter inside that window - key repeat,
 * dictation's Enter plus a manual one, the send button - is the same submit
 * again. It used to read the same draft, resume after the first had marked the
 * tab busy, and queue a duplicate.
 *
 * Taking the draft before the probe already makes the repeat read an empty box.
 * This catches what that cannot: a render that has not landed yet, so the
 * repeat still holds the same `stagedImages` array. It matches on CONTENT, not
 * just on the tab, because a message the user typed after the first was taken
 * is new and must go through (it queues behind the first) - ignoring every
 * Enter for the length of a stalled probe would swallow it.
 *
 * Module scope, not a ref: a ref belongs to one hook instance, and the guard
 * has to hold for the tab.
 */
const composerSubmitsInFlight = new Map<string, ComposerSubmit[]>();

/** What one composer submit read from the draft: the typed text and the staged images. */
interface ComposerSubmit {
	text: string;
	images: string[];
}

/**
 * Whether `submit` repeats one still in flight on the tab `key` names (`<agent id>:<tab id>`).
 * Chips are never a repeat: they are read live, so any still staged were staged after the first
 * submit took its own. One rule for every mode: a local, SSH, and hosted send all ask it.
 */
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

/** Mark `submit` in flight on the tab `key` names. Call the returned release when it lands. */
function holdComposerSubmit(key: string, submit: ComposerSubmit): () => void {
	composerSubmitsInFlight.set(key, [...(composerSubmitsInFlight.get(key) ?? []), submit]);
	return () => {
		const remaining = (composerSubmitsInFlight.get(key) ?? []).filter((entry) => entry !== submit);
		if (remaining.length > 0) composerSubmitsInFlight.set(key, remaining);
		else composerSubmitsInFlight.delete(key);
	};
}

/**
 * Whether a hosted agent's send runs on this machine, as it does for a local or SSH agent, instead
 * of going to the host. `/wizard` and a message to a running wizard do: the wizard panel draws in
 * this window's composer and its own conversation spawns over the SSH remote the hosted record
 * keeps, so it runs on the host's machine; its tab name and provider session go to the host tab
 * when it ends (`settleHostedWizardTab()`). `/history` and `/skills` go to the host as the typed
 * text, and the host runs them for the tab (`parseMaestroBuiltinCommand()`); `/btw` is asked of the
 * host before this (`askSideQuestion()`). A held send goes too: the host queues it paused.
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

/**
 * The prompt command a slash message names: one of the user's custom AI commands, or one the
 * agent advertised with a prompt (never for Grok, whose slash text is its own native command).
 */
function findPromptCommand(
	baseCommand: string,
	customAICommands: readonly CustomAICommand[],
	session: Pick<Session, 'toolType' | 'agentCommands'>
): Pick<CustomAICommand, 'command' | 'description' | 'prompt'> | undefined {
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

/**
 * Whether a composer send names its tab from `text`, in every mode. A local send returns before
 * the namer for Maestro's own commands, a matched prompt command, and any Grok slash command; the
 * rest (a message, or slash text the agent takes as typed) is named. A hosted send asks the same.
 */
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

/**
 * The recall history (Up arrow in the composer) with `typed` added, as every send adds what the
 * user typed: trimmed, skipped when empty or the same as the newest entry. Same array back then.
 */
function withRecallEntry(history: readonly string[] | undefined, typed: string): string[] {
	const current = history ? [...history] : [];
	const text = typed.trim();
	if (!text || current[current.length - 1] === text) return current;
	return [...current, text];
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

			// Pin the target tab before any async work. The user can switch tabs while
			// process reconciliation or agent configuration is in flight, but this send
			// must keep using the tab that owned the submitted input.
			const targetTabId = activeSession
				? (options?.tabId ?? getActiveTab(activeSession)?.id)
				: undefined;
			const resolveTargetTab = (session: Session) =>
				targetTabId ? session.aiTabs.find((tab) => tab.id === targetTabId) : getActiveTab(session);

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

			const capturedCrewCandidate: { preamble: string; workspaceHash: string } | null = (() => {
				if (!crewFeatureEnabled || !activeSession) return null;
				if (options?.crewContext !== undefined) {
					const explicit = options.crewContext?.trim() || null;
					return explicit ? { preamble: explicit, workspaceHash: '' } : null;
				}
				if (!ownsComposerCrewDraft) return null;
				const liveDraft = useCrewStore.getState().activeDraft;
				const draftPreamble = liveDraft?.preamble?.trim() || null;
				if (!draftPreamble) return null;
				return { preamble: draftPreamble, workspaceHash: liveDraft?.workspaceHash?.trim() || '' };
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
				notifyToast({
					color: 'yellow',
					title: 'Message not submitted',
					message: 'The selected AI tab no longer exists. Your draft was kept.',
					dismissible: true,
					skipCustomNotification: true,
					skipOsNotification: true,
				});
				return;
			}

			// Handle command mode: the composer is in `!` mode, so the draft is a
			// shell command rather than a message. Checked before everything else
			// because the agent is bypassed entirely - no queueing, no busy state,
			// no spawn. The command runs immediately even while the agent is
			// working, which is the point: check something without interrupting
			// the turn.
			//
			// Gated on the composer's mode flag, NOT on a leading `!` in the text:
			// the bang is consumed on entry, so by here the draft is the bare
			// command (and may legitimately contain bangs of its own).
			// The mode belongs to the draft, so it only applies to a composer submit:
			// replaying a message while the composer sits in `!` mode must send that
			// message to the agent, not run it as a shell command.
			const composerMode: ComposerCommandMode =
				activeSession.inputMode === 'ai' && isComposerSubmit ? isCommandMode() : 'off';
			if (composerMode !== 'off' && !isWizardActive) {
				const commandText = effectiveInputValue.trim();
				if (!commandText) {
					// Empty command line: nothing to run or ask for, and it must not fall
					// through to the agent - the user is sitting in a shell prompt, not
					// composing a message.
					return;
				}

				const targetTab = getActiveTab(activeSession);
				if (!targetTab) {
					logger.error('[processInput] Command mode: no active tab to render output into');
					return;
				}

				clearComposerText();

				if (composerMode === 'ai') {
					// AI command mode: nothing runs yet. Ask for a command line and let
					// the composer's proposal card take the keyboard until the user
					// answers. A second Enter while one is already pending would start a
					// competing request for the same tab, so it is ignored.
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

			// Built-in /btw side question (AI mode, Claude Code only). Handled ahead of
			// the hosted send and the queue further down, because it must run NOW even
			// while the tab is busy: it forks the tab's session instead of adding a turn
			// to it, and the answer goes to a card above the composer, never into the
			// transcript. A hosted agent's host forks its own tab (`askSideQuestion()`
			// routes it), and the same card draws the answer here.
			// Not while the wizard is active: its panel replaces the composer, so the
			// card would never render and the answer would be lost.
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

			// A hosted agent's turns run on its Federation host: the message, its images, and this
			// tab's own settings go there (`sendHostedTurn()`), and the host queues it when the tab is
			// busy. Nothing spawns here. The draft clears only once the host took it, so a host that
			// is down leaves it in place. `/wizard` and a running wizard take the path below, as
			// they do for every agent (`hostedSendRunsHere()`). So does a message that `@mentions`
			// another agent: the mentioned agent is in this machine's roster, so the mention plans
			// and consults here as for a local agent (bubble, hold, hand-off), and its turn reaches
			// the host through this machine's queue (`sendTakenItemToHost()`).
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
			// This machine holds a line for the tab (a turn on its way to the host, a consult's hold,
			// a mention waiting its turn): the message waits behind it, as it would for a local agent,
			// instead of overtaking it.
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

				// Design Mode chips expand into the message exactly as a local send expands them:
				// each chip's block ahead of the typed text, its screenshot after the staged images.
				let hostedText = text;
				let hostedImages = effectiveImages;
				if (designPicks.length > 0) {
					const expanded = expandDesignPicks(designPicks, text);
					hostedText = expanded.text;
					if (expanded.images.length > 0) hostedImages = [...effectiveImages, ...expanded.images];
				}

				// The host round trip is the window a second Enter lands in (key repeat, the send
				// button). Same content guard the local path uses, so it is not sent twice.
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
				// Cast so TS does not narrow them to their initial values: the ordered task assigns both.
				let receipt = null as Awaited<ReturnType<typeof sendHostedTurn>>;
				// A host that is not connected sends nothing; the message is then kept for an automatic
				// retry, as an SSH agent's is when its link is down (`keepTurnForHost()`).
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
					// One send per tab at a time, so messages reach the host, or are kept, in typed order.
					await inHostTabOrder(hostedKey, async () => {
						// An earlier message of this tab still waits for its retry: this one waits behind it.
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
							// Named from what the user typed, as a local send is (chips only: their blocks).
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
				// Steer Running Turn: the host queued the draft behind its running turn, which is
				// what a steer starts from, as the local path above queues it first.
				if (options?.steer && receipt?.status === 'queued' && targetTabId) {
					void steerHostedSentMessage(activeSession, targetTabId, receipt.itemId);
				}
				if ((receipt || kept) && isComposerSubmit) {
					// The host round trip is a window the user may type the next message in: clear only
					// what this submit took.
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
				// Up arrow recalls it, as it recalls a message a local send took.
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
				// Not command mode, so unwrap the escape: `\!foo` was the user asking
				// for a literal `!foo` message. AI mode only - in the shell, `\!` is
				// the shell's own escape and must survive untouched.
				effectiveInputValue = stripShellCommandEscape(effectiveInputValue);
			}

			// Handle slash commands
			// Note: slash commands are queued like regular messages when agent is busy
			if (effectiveInputValue.trim().startsWith('/')) {
				const commandText = effectiveInputValue.trim();
				const isTerminalMode = activeSession.inputMode === 'terminal';

				// Handle built-in /history command (only in AI mode)
				// This is intercepted here because it requires Maestro to handle the synopsis generation
				// rather than passing through to the agent (which may not support it or require special permissions)
				if (!isTerminalMode && commandText === '/history' && onHistoryCommand) {
					clearComposerText();

					// Execute the history command handler asynchronously
					onHistoryCommand().catch((error) => {
						logger.error('[processInput] /history command failed:', undefined, error);
					});
					return;
				}

				// Handle built-in /wizard command (only in AI mode)
				// This starts the inline planning wizard for Auto Run documents
				// The command can have optional arguments: /wizard <natural language input>
				// Match exactly "/wizard" or "/wizard " followed by arguments (not "/wizardry" etc.)
				const isWizardCommand = commandText === '/wizard' || commandText.startsWith('/wizard ');
				if (!isTerminalMode && isWizardCommand && onWizardCommand) {
					// Extract arguments after '/wizard ' (everything after the command)
					const args = commandText.slice('/wizard'.length).trim();

					clearComposerText();

					// Execute the wizard command handler with the argument text
					onWizardCommand(args);
					return;
				}

				// Handle built-in /skills command (only in AI mode, only for Claude Code sessions)
				// This lists available Claude Code skills for the current project
				if (
					!isTerminalMode &&
					commandText === '/skills' &&
					onSkillsCommand &&
					activeSession.toolType === 'claude-code'
				) {
					clearComposerText();

					// Execute the skills command handler asynchronously
					onSkillsCommand().catch((error) => {
						logger.error('[processInput] /skills command failed:', undefined, error);
					});
					return;
				}

				// Workbench interactive slash commands across all harnesses (gated on encoreFeatures.ompWorkbench)
				if (!isTerminalMode && useSettingsStore.getState().encoreFeatures.ompWorkbench === true) {
					const workbench = resolveWorkbenchCommand(commandText, activeSession);
					if (workbench === '/bgjobs') {
						clearComposerText();
						useOmpWorkbenchStore.getState().setBgJobsOpen(true, 'jobs');
						return;
					}
					if (workbench === '/import-sessions') {
						clearComposerText();
						useOmpWorkbenchStore.getState().setImportSessionsOpen(true);
						return;
					}
					if (workbench === '/sync') {
						clearComposerText();
						const currentTab = getActiveTab(activeSession);
						if (currentTab?.id) {
							void refreshTabFromExternalSession(activeSession.id, currentTab.id);
						}
						return;
					}
					if (workbench === '/tree') {
						clearComposerText();
						useOmpWorkbenchStore.getState().setTreeModalOpen(true);
						return;
					}
					if (workbench === '/stack') {
						clearComposerText();
						useOmpWorkbenchStore.getState().setStackPopoverOpen(true);
						return;
					}
					if (workbench === '/compact') {
						const activeTab = resolveTargetTab(activeSession);
						const runtime = selectOmpRuntimeForTab(
							useOmpWorkbenchStore.getState().sessions,
							activeSession.id,
							activeTab?.id
						);
						if (runtime?.warm) {
							clearComposerText();
							void useOmpWorkbenchStore.getState().compactSession(runtime.sessionId, activeTab?.id);
							return;
						}
					}
				}

				// Check for custom AI commands (only in AI mode)
				if (!isTerminalMode) {
					// Match the command name; the canonical queue builder retains its arguments.
					const firstWhitespaceIndex = commandText.search(/\s/);
					const baseCommand =
						firstWhitespaceIndex === -1
							? commandText
							: commandText.substring(0, firstWhitespaceIndex);

					// Check custom AI commands first, then agent-discovered commands with prompts
					const matchingCustomCommand = findPromptCommand(
						baseCommand,
						customAICommands,
						activeSession
					);
					// Any other Grok slash text is a native command: admitted against this
					// tab's live catalog, or refused here keeping the draft, images and target.
					// No naming, mention consult, Claude skill scan or ordinary prompt follows.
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
					// The queue drain re-admits a native command against the catalog current
					// when it runs, and the host revalidates it on the new process.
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

						// Execute the custom AI command by sending its prompt
						clearComposerText(); // We're in AI mode here (isTerminalMode === false)

						// Custom prompts use the existing queue dispatcher, including idle sends.
						// Check both session busy state AND AutoRun state
						// AutoRun runs in isolation and doesn't set session to busy, so we check it explicitly
						const isAutoRunActive = getBatchState(activeSession.id).isRunning;
						// Forced parallel: explicit user override (Cmd+Shift+Enter / Force Send button).
						// Mirrors the regular message path - only THIS tab's state matters; cross-tab
						// busyness and AutoRun are intentionally bypassed.
						const forceParallel = resolveForceParallel(options?.forceParallel);
						// Agent Resilience holds the line for this tab - see the message
						// path below for the full reasoning. A held tab is idle, so
						// without this the command would spawn straight into the wall.
						const retryHoldsTab = hasPendingRetry(
							activeSession.id,
							activeTab?.id || activeSession.activeTabId
						);
						// A hosted tab whose turn is on its way to the host, or whose consult waits for
						// its turn there, holds its line here: the command waits behind it, as a
						// message does (`hostedTabHoldsLine()`).
						const hostedLineHoldsTab = hostedTabHoldsLine(
							activeSession.id,
							activeTab?.id || activeSession.activeTabId
						);
						// Still moved onto a host: queue it like a message, it runs once the agent is home.
						const sessionIsIdle =
							!options?.hold &&
							!retryHoldsTab &&
							!hostedLineHoldsTab &&
							!isAwaitingComeHome(activeSession) &&
							(forceParallel
								? activeTab?.state !== 'busy'
								: activeSession.state !== 'busy' && !isAutoRunActive);

						// Keep the raw command and arguments. The queue owns expansion once,
						// against the target it admits; no Git read or template pass runs here.
						const queuedItem: QueuedItem = {
							...buildQueuedMessageItem({
								session: activeSession,
								tab: activeTab,
								text: commandText,
								images: effectiveImages,
								slashCommand: true,
							}),
							querySource,
							commandDescription: queuedCommand.description,
							...(matchingCustomCommand && capturedCrewDraftPreamble
								? { agentContext: capturedCrewDraftPreamble }
								: {}),
							...(forceParallel && { forceParallel: true }),
							...(options?.hold && { paused: true }),
						};

						// If session is idle, we need to set up state and process immediately
						// If session is busy, just add to queue - it will be processed when current item finishes
						if (sessionIsIdle) {
							// Set up session and tab state for immediate processing
							// NOTE: Don't add to executionQueue when processing immediately - it's not actually queued,
							// and adding it would cause duplicate display (once as sent message, once in queue section)
							updateSessionWith(resolvedSessionId, (s) => {
								// Set the target tab to busy
								const updatedAiTabs = s.aiTabs.map((tab) =>
									tab.id === queuedItem.tabId
										? {
												...tab,
												state: 'busy' as const,
												thinkingStartTime: Date.now(),
												...codifyTurnSettings(tab, s),
											}
										: tab
								);

								return {
									...s,
									state: 'busy' as SessionState,
									busySource: 'ai',
									thinkingStartTime: Date.now(),
									currentCycleTokens: 0,
									currentCycleBytes: 0,
									aiTabs: updatedAiTabs,
									// Don't add to queue - we're processing immediately, not queuing
									aiCommandHistory: Array.from(
										new Set([...(s.aiCommandHistory || []), commandText])
									).slice(-50),
								};
							});

							// Process immediately after state is set up
							// 50ms delay allows React to flush the setState above, ensuring the session
							// is marked 'busy' before processQueuedItem runs (prevents duplicate processing)
							setTimeout(() => {
								// Rejects on a dispatch failure. This item was never queued (it
								// is being sent immediately), so agentStore's recovery is what
								// puts it INTO the queue rather than back - the prompt survives
								// a failed spawn instead of disappearing from the composer.
								processQueuedItemRef.current?.(resolvedSessionId, queuedItem).catch((err) => {
									logger.error(
										'[useInputProcessing] Immediate command dispatch failed, prompt queued',
										undefined,
										err
									);
								});
							}, 50);
						} else {
							// Session is busy - just add to queue
							updateSessionWith(resolvedSessionId, (s) => ({
								...s,
								executionQueue: [...s.executionQueue, queuedItem],
								aiCommandHistory: Array.from(
									new Set([...(s.aiCommandHistory || []), commandText])
								).slice(-50),
							}));
						}
						// A replayed command never took the draft's images, so it leaves them.
						if (isComposerSubmit && !usingOverrideImages) setStagedImages([]);
						return;
					}
				}
			}

			const currentMode = activeSession.inputMode;

			// The draft as the user left it, before the chips are expanded into it.
			// What reads the user's own words reads this: the repeat guard, the tab
			// namer, and the recall history. The @mention resolution reads it plus
			// the chips' notes (`mentionPlanText` below). None of them sees a chip's
			// page content.
			const typedText = effectiveInputValue;
			const typedImages = effectiveImages;
			// The chips' page-derived text the expansion placed in the message.
			// Every queued copy carries it, so the drain and a queue edit re-plan
			// `@mentions` from the message without the page's words.
			let designPickFields: Pick<QueuedItem, 'designPickPageText'> = {};
			// What `@mentions` are resolved from: the message with the chips' page
			// text taken out, the same text the drain and a queue edit resolve from.
			let mentionPlanText = typedText;
			if (designPicks.length > 0) {
				// From here on the message is what the agent receives: each chip's
				// block, then the typed text, with the chips' screenshots after the
				// staged images. A queued, retried, or requeued copy carries the same.
				const expanded = expandDesignPicks(designPicks, typedText);
				effectiveInputValue = expanded.text;
				if (expanded.images.length > 0) effectiveImages = [...typedImages, ...expanded.images];
				if (expanded.pageText.length > 0)
					designPickFields = { designPickPageText: expanded.pageText };
				mentionPlanText = withoutDesignPickPageText(expanded.text, expanded.pageText);
			}
			// A send with nothing typed (chips only) is named from its chips' blocks.
			const namingText = typedText.trim() ? typedText : effectiveInputValue;

			// Only a composer submit reads the draft, so only it can read it twice.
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

			// Desktop owns its queue and takes the draft before probing. Remote
			// clients keep it until readiness is known: a failed read cannot turn
			// unsubmitted input into a local-only host queue item.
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
				// Switching owners flushes the original draft. Clear only the submitted
				// fields there, without cancelling or stamping the new owner's composer.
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
						notifyToast({
							color: 'yellow',
							title: 'Message not submitted',
							message:
								'Could not verify the host connection. Your draft was kept; reconnect and review host state before sending again.',
							dismissible: true,
							skipCustomNotification: true,
							skipOsNotification: true,
						});
						requestWebBridgeReconcile();
						return null;
					}
					return state;
				} finally {
					releaseSubmit?.();
				}
			};

			// Handle wizard mode - route messages to wizard sendMessage instead of normal AI processing
			// This allows the wizard to have its own conversation without affecting the regular AI queue
			if (currentMode === 'ai' && isWizardActive && onWizardSendMessage) {
				// Don't allow slash commands in wizard mode (except /wizard which ends/restarts it).
				// Judged on what the user typed, not on the chips expanded around it.
				if (typedText.trim().startsWith('/') && !typedText.trim().startsWith('/wizard')) {
					// Ignore slash commands in wizard mode
					logger.info(
						'[processInput] Ignoring slash command in wizard mode:',
						undefined,
						typedText.trim()
					);
					return;
				}

				// Capture staged images before clearing
				const imagesToSend = effectiveImages.length > 0 ? [...effectiveImages] : undefined;

				// Name the wizard tab from what the user is asking it to plan. The tab
				// opened on the "Wizard" placeholder because it existed before anyone knew
				// the subject; this replaces the placeholder with `wizard: <topic>` and
				// then leaves the tab alone. Retries on later sends if naming failed.
				const wizardTab = getActiveTab(activeSession);
				if (wizardTab) {
					requestWizardTabAutoName(
						activeSession,
						wizardTab.id,
						namingText,
						(wizardTab.wizardState?.conversationHistory ?? [])
							.filter((message) => message.role === 'user')
							.map((message) => message.content)
					);
				}

				clearComposer();

				// Send to wizard (with images if any were staged)
				onWizardSendMessage(effectiveInputValue, imagesToSend).catch((error) => {
					logger.error('[processInput] Wizard message failed:', undefined, error);
				});
				return;
			}

			// Trigger automatic tab naming. Retries on every send until the tab has a name,
			// so a failed/timed-out first attempt doesn't leave the tab permanently unnamed.
			//
			// MUST stay ahead of the execution-queue branch below. Naming needs only the
			// user's text and the target tab, never the spawn, but the queue branch ends in
			// an early `return` and the dequeue path (agentStore.processQueuedItem) does no
			// naming of its own. Sitting after it meant a first message sent while any other
			// tab was busy got queued and the tab stayed permanently unnamed - the retry
			// never fires because there is no second send. (The drain and remote
			// dispatch now name too, so this is no longer the only entry point.)
			const activeTabForNaming = resolveTargetTab(activeSession);
			if (currentMode === 'ai' && activeTabForNaming) {
				requestTabAutoNameForMessage(activeSession, activeTabForNaming.id, namingText);
			}

			// Cross-agent @mentions (Phase 03). RESOLVE ONLY - nothing is consulted
			// here. Which agents this message pings is needed now (a leading mention
			// suppresses the local send), but the consult itself must not fire until
			// this message is actually dispatched: a message sent while the agent is
			// busy goes to the execution queue, and pulling the mentioned agent in at
			// submit time would have it answering a question the user has not asked
			// yet. A queued message carries the intent as `crossAgentMention` and is
			// consulted at dequeue time instead (agentStore.processQueuedItem).
			//
			// Gated on `overrideInputValue === undefined` so it resolves exactly once,
			// on a real input-box submit - not on queued replays / force-sends, which
			// pass an override value.
			//
			// Resolved from the message without its Design Mode chips' page text
			// (typed text and notes): a chip's page content must not pull in an agent
			// the user never named. The consult itself still gets the whole message.
			const mentionSourceTabId = resolveTargetTab(activeSession)?.id || activeSession.activeTabId;
			const crossAgentMentionPlan =
				currentMode === 'ai' && overrideInputValue === undefined && onPlanCrossAgentMentions
					? onPlanCrossAgentMentions(mentionPlanText, activeSession, mentionSourceTabId)
					: null;

			if (crossAgentMentionPlan) {
				const sourceTab = resolveTargetTab(activeSession);

				// The message leads with an `@agent` mention, so it is addressed only at
				// the consulted agent(s) and this agent does not answer it - or it asks
				// for the consult FIRST, so this agent answers only once the consult
				// hold releases with the replies. Either way nothing spawns here.
				if (crossAgentMentionPlan.suppressLocal) {
					// ...but "this agent doesn't answer it" is NOT the same as "it has
					// nothing to wait for". When the user has already put work in front
					// of it - a turn in flight, an item in the queue - the POSITION of
					// the message is the instruction ("finish the commit, THEN have them
					// sync"). Queue it as a mention-only item and let the drain fire the
					// consult when its turn comes, exactly like any other queued message.
					//
					// Main-process ownership is authoritative for "is a turn live": the
					// store can still read idle for a moment after a turn starts, and a
					// consult fired in that window is exactly the premature ping this
					// whole path exists to prevent.
					const mentionProbe = await probeForSubmit(mentionSourceTabId);
					if (!mentionProbe) return;
					const liveMentionSession = getSessionById(activeSession.id) ?? activeSession;
					const connectionHold = liveMentionSession.executionQueue.some(
						(item) => item.waitingForConnection
					);
					if (
						options?.hold ||
						mentionProbe.probeFailed ||
						mentionProbe.anyActive ||
						hasWorkAheadOfNewMessage(liveMentionSession, {
							autoRunActive: getBatchState(activeSession.id).isRunning,
						})
					) {
						const activeTab = resolveTargetTab(liveMentionSession);
						const mentionQueuedItem: QueuedItem = {
							id: generateId(),
							timestamp: Date.now(),
							tabId: activeTab?.id || activeSession.activeTabId,
							type: 'message',
							querySource,
							text: effectiveInputValue,
							images: [...effectiveImages],
							...designPickFields,
							tabName:
								activeTab?.name ||
								(activeTab?.agentSessionId
									? activeTab.agentSessionId.split('-')[0].toUpperCase()
									: 'New'),
							readOnlyMode: activeTab?.readOnlyMode === true,
							...queuedMentionFields(crossAgentMentionPlan),
							crossAgentOnly: true,
							...(options?.hold && { paused: true }),
							...((mentionProbe.probeFailed || connectionHold) && {
								waitingForConnection: true,
							}),
						};

						updateSessionWith(resolvedSessionId, (s) => {
							const trimmed = typedText.trim();
							const priorHistory = s.aiCommandHistory || [];
							return {
								...s,
								aiCommandHistory:
									trimmed && priorHistory[priorHistory.length - 1] !== trimmed
										? [...priorHistory, trimmed].slice(-50)
										: priorHistory,
								executionQueue: [...s.executionQueue, mentionQueuedItem],
							};
						});
						// An @mention cannot be steered; asking anyway reports why.
						if (options?.steer) {
							void steerQueuedItemOrExplain(resolvedSessionId, mentionQueuedItem.id);
						}

						clearComposerUnlessTaken();
						if (mentionProbe.probeFailed) {
							requestWebBridgeReconcile();
						}
						return;
					}

					// Nothing ahead of it, so consult now. Record the user's bubble (the
					// streamed cross-agent replies need an anchor, and the user should see
					// what they asked), then STOP: do not queue or dispatch to the source
					// agent, do not mark it busy.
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
						source: 'user',
						text: effectiveInputValue,
						images: [...effectiveImages],
					} satisfies LogEntry;

					updateSessionWith(resolvedSessionId, (s) => {
						const tab = resolveTargetTab(s);
						if (!tab) return s;
						const trimmed = typedText.trim();
						const priorHistory = s.aiCommandHistory || [];
						const aiCommandHistory =
							trimmed && priorHistory[priorHistory.length - 1] !== trimmed
								? [...priorHistory, trimmed].slice(-50)
								: priorHistory;
						return {
							...s,
							aiCommandHistory,
							aiTabs: s.aiTabs.map((t) =>
								t.id === tab.id ? { ...t, logs: [...t.logs, mentionOnlyEntry] } : t
							),
						};
					});

					// Mirror the bubble to other windows, matching the normal user-entry
					// broadcast below (best-effort; a failed mirror must not block send).
					window.maestro.process
						.broadcastUserInput({
							originId: getInputBroadcastOriginId(),
							sessionId: activeSession.id,
							tabId: sourceTab?.id,
							inputMode: 'ai',
							entry: mentionOnlyEntry,
						})
						.catch((error) => {
							logger.error(
								'[processInput] Failed to broadcast mention-only user input:',
								undefined,
								error
							);
						});

					// Clear the composer.
					clearComposerUnlessTaken();
					return;
				}
			}

			// Queue messages when AI is busy (only in AI mode)
			// For read-only mode tabs: only queue if THIS TAB is busy (allows parallel execution)
			// For write mode tabs: queue if ANY tab in session is busy (prevents conflicts)
			// EXCEPTION: Write commands can bypass the queue and run in parallel if ALL busy tabs
			// and ALL queued items are read-only
			if (currentMode === 'ai') {
				const activeTab = resolveTargetTab(activeSession);
				const isReadOnlyMode = activeTab?.readOnlyMode === true;

				// Main-process ownership is authoritative: the renderer can briefly say
				// "idle" before the process-exit event has reconciled into session state,
				// and spawning another turn with the same id would replace the live
				// process and discard its eventual response. A failed probe holds the
				// message until bridge recovery can answer authoritatively.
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

				// The probe above is the ONLY await between the user's Enter and the
				// busy-state write further down; everything in between is synchronous.
				// So N sends parked on a stalled bridge all resume one at a time, and
				// each still holds the `activeSession` snapshot taken BEFORE its await
				// - which said idle for every one of them. All N therefore skipped
				// this gate and all N called spawn: one won and main refused the rest
				// with "Agent process already running", whose handler used to drop the
				// message outright. One field report lost 34 of 35 messages that way.
				//
				// Re-read the store here so a send that resumes second sees the busy
				// state the send that resumed first just wrote, and queues behind it.
				// The store's `set` runs its updater synchronously, so by the time a
				// later handler reaches this line the earlier one's write is visible.
				const liveSession = getSessionById(activeSession.id) ?? activeSession;
				const liveTab = resolveTargetTab(liveSession) ?? activeTab;
				const connectionHold = liveSession.executionQueue.some((item) => item.waitingForConnection);
				const queuedWorkAhead = hasRunnableQueueItem(liveSession.executionQueue);
				// Still moved onto a host and on its way home: hold the message, it runs once the
				// agent is back. A spawn now would resume the provider session the host owns.
				const comingHome = isAwaitingComeHome(liveSession);

				// Check if write command can bypass queue (all running/queued items are read-only)
				const canWriteBypassQueue = (): boolean => {
					if (isReadOnlyMode) return false; // Only applies to write commands
					if (liveSession.state !== 'busy') return false; // Nothing to bypass

					// Check all busy tabs are in read-only mode. Include orphaned
					// (closed-but-still-thinking) tabs: they keep writing in the background
					// and hold the single-writer slot just like a visible busy tab. Omitting
					// them lets a new write spawn concurrently with an orphan (single-writer
					// violation when a tab is closed mid-send).
					const busyTabs = getBusyTabs(liveSession, { includeOrphans: true });
					const allBusyTabsReadOnly = busyTabs.every((tab) => tab.readOnlyMode === true);
					if (!allBusyTabsReadOnly) return false;

					// Check all queued items are from read-only tabs
					const allQueuedReadOnly = liveSession.executionQueue.every(
						(item) => item.readOnlyMode === true
					);
					if (!allQueuedReadOnly) return false;

					return true;
				};

				// Check if AutoRun is active for this session
				// AutoRun runs batch operations in isolation (doesn't set session to busy),
				// so we need to explicitly check the batch state to prevent write conflicts
				const isAutoRunActive = getBatchState(activeSession.id).isRunning;

				// Forced parallel: user bypassed the queue via the modifier shortcut,
				// or "always" mode is on (every send force-parallels).
				const forceParallel = resolveForceParallel(options?.forceParallel);

				// Determine if we should queue this message
				// Read-only tabs can run in parallel - only queue if this specific tab is busy
				// Write mode tabs must wait for any busy tab to finish
				// EXCEPTION: Write commands bypass queue when all running/queued items are read-only
				// ALSO: Always queue write commands when AutoRun is active (to prevent file conflicts)
				// FORCE PARALLEL: queues only when THIS tab is busy (skips cross-tab and AutoRun wait).
				// When the tab finishes, the queued item dispatches immediately without waiting for other tabs.
				const processStateRequiresQueue =
					processState.probeFailed ||
					sameTabProcessActive ||
					(!forceParallel &&
						!isReadOnlyMode &&
						liveSession.state !== 'busy' &&
						anySessionAiProcessActive);

				// Agent Resilience holds the line: this tab's provider just refused a
				// turn and a retry is counting down for it. The tab reads IDLE while it
				// waits, so every busy-based rule below says "send now" - and sending
				// now is wrong twice over. The message burns against the same wall, AND
				// the dispatch supersedes the pending retry (see retryStore.noteDispatch),
				// discarding the prompt that retry was holding. That is how one quota
				// wall used to eat a whole conversation, one message per Enter.
				//
				// Queue instead, so the retry keeps its place and the queue drains in
				// order behind it once it lands. This overrides forceParallel on purpose:
				// force-parallel bypasses BUSY-TAB serialization, and a provider wall is
				// not that. Releasing early is a deliberate act (Cancel or Retry Now on
				// the countdown banner), not a side effect of hitting Enter again.
				const retryHoldsTab = hasPendingRetry(
					liveSession.id,
					liveTab?.id || liveSession.activeTabId
				);

				// This tab's previous turn consulted another agent and is waiting on
				// the reply to finish. A new message sent now would land between that
				// turn and its conclusion, so it queues behind the hold - forced
				// parallel included, since the hold is this tab's own unfinished turn.
				const consultHoldsTab = hasConsultHoldForTab(
					liveSession.executionQueue,
					liveTab?.id || liveSession.activeTabId
				);

				// A hosted agent's turn runs on its host, so it never spawns here: it queues, and the
				// drain sends it there as it fires its `@mentions` (`sendTakenItemToHost()`).
				const hostedTurn = !!hostedTargetOf(liveSession);

				const shouldQueue =
					hostedTurn ||
					options?.hold ||
					comingHome ||
					connectionHold ||
					retryHoldsTab ||
					consultHoldsTab ||
					processStateRequiresQueue ||
					(!forceParallel && queuedWorkAhead) ||
					(forceParallel
						? liveTab?.state === 'busy' // Force parallel: only queue if THIS tab is busy
						: isReadOnlyMode
							? liveTab?.state === 'busy' // Read-only: only queue if THIS tab is busy
							: (liveSession.state === 'busy' && !canWriteBypassQueue()) || isAutoRunActive); // Write mode: queue if busy OR AutoRun active

				// Debug logging to diagnose queue issues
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
					shouldQueue,
					queueLength: liveSession.executionQueue.length,
				});

				if (shouldQueue) {
					const verifiedQueuedCrewPreamble = capturedCrewCandidate
						? await resolveVerifiedCrewDraftPreamble(liveSession)
						: null;
					const queuedItem: QueuedItem = {
						id: generateId(),
						timestamp: Date.now(),
						tabId: liveTab?.id || liveSession.activeTabId,
						type: 'message',
						querySource,
						text: effectiveInputValue,
						images: [...effectiveImages],
						...designPickFields,
						// See the slash-command path above: a fallback label, not the
						// name the queue actually renders.
						tabName: liveTab ? getTabDisplayName(liveTab) : undefined,
						readOnlyMode: isReadOnlyMode,
						...(forceParallel && { forceParallel: true }),
						...(options?.hold && { paused: true }),
						// Consult the mentioned agent(s) when this item is dispatched, not
						// now: see the mention-resolution block above.
						...queuedMentionFields(crossAgentMentionPlan),
						...((processState.probeFailed || connectionHold) && {
							waitingForConnection: true,
						}),
						// Freeze the model/effort now - see the slash-command queue path
						// above. Queuing is the send; the dispatch happens later.
						turnSettings: captureQueuedTurnSettings(liveTab, liveSession),
						...(verifiedQueuedCrewPreamble ? { agentContext: verifiedQueuedCrewPreamble } : {}),
					};

					// Add to queue - will be processed when:
					// - Auto Run completes (via onProcessQueueAfterCompletion callback)
					// - Current agent task completes (via onExit handler)
					// Note: We intentionally do NOT process immediately even if session is idle,
					// because when Auto Run is active, write-mode messages should wait for Auto Run
					// to complete to prevent file conflicts.
					updateSessionWith(resolvedSessionId, (s) => {
						const reconciledAiTabs = sameTabProcessActive
							? s.aiTabs.map((tab) =>
									tab.id === queuedItem.tabId
										? {
												...tab,
												state: 'busy' as const,
												thinkingStartTime:
													tab.thinkingStartTime || activeProcessStartTime || Date.now(),
											}
										: tab
								)
							: s.aiTabs;
						return {
							...s,
							...(processStateRequiresQueue &&
								!processState.probeFailed && {
									state: 'busy' as SessionState,
									busySource: 'ai' as const,
									thinkingStartTime: s.thinkingStartTime || activeProcessStartTime || Date.now(),
									aiTabs: reconciledAiTabs,
								}),
							executionQueue: [...s.executionQueue, queuedItem],
						};
					});
					// Sending is the user moving past the error, exactly as the direct
					// send below clears it. A queued send has to say so explicitly: an
					// agent in 'error' never drains its queue (useQueueProcessing only
					// dispatches from 'idle'), so a message queued behind work that was
					// already waiting when the error landed sat there until the user
					// found the banner's X. A provider-limit pause is the exception: its
					// queue is held on purpose until the auto-resume coordinator sees the
					// window reopen, and draining now would only hit the same wall.
					if (liveSession.state === 'error' && !isLimitPausedSession(liveSession)) {
						useAgentStore.getState().clearAgentError(resolvedSessionId);
					}
					// Steer Running Turn: the draft is a queued item now, which is what a
					// steer starts from. One that cannot be steered stays queued and the
					// service says why.
					if (options?.steer) {
						void steerQueuedItemOrExplain(resolvedSessionId, queuedItem.id);
					}

					clearComposerUnlessTaken();
					if (processState.probeFailed) {
						requestWebBridgeReconcile();
					}
					return;
				}
			}

			// This message dispatches now, so its consults fire now too - just before
			// the source agent's own turn, matching the order the user sees (or a
			// hand-off is armed for when that turn ends). The result is what this
			// turn's prompt has to be told about.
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

			// Check if we're in read-only mode for the log entry (tab setting OR Auto Run without worktree).
			// Force Send (Cmd+Shift+Enter / the Force Send button on a queued item) is an explicit user
			// override - skip the Auto Run gate, but still honor the tab's own readOnlyMode setting.
			const activeTabForEntry = currentMode === 'ai' ? resolveTargetTab(activeSession) : null;
			const currentBatchState = getBatchState(activeSession.id);
			const isForceParallelEntry = resolveForceParallel(options?.forceParallel);
			const isAutoRunReadOnly =
				currentBatchState.isRunning && !currentBatchState.worktreeActive && !isForceParallelEntry;
			const isReadOnlyEntry = activeTabForEntry?.readOnlyMode === true || isAutoRunReadOnly;

			const newEntry = {
				id: generateId(),
				timestamp: Date.now(),
				source: 'user',
				text: effectiveInputValue,
				images: [...effectiveImages],
				...(isReadOnlyEntry && { readOnly: true }),
				...(isForceParallelEntry && { forceParallel: true }),
			} satisfies LogEntry;
			const userInputBroadcast = {
				originId: getInputBroadcastOriginId(),
				sessionId: activeSession.id,
				tabId: activeTabForEntry?.id,
				inputMode: currentMode,
				entry: newEntry,
			};

			// Track shell CWD changes when in terminal mode
			// For SSH sessions, use remoteCwd; for local sessions, use shellCwd
			// Check both sshRemoteId (set after spawn) and sessionSshRemoteConfig.enabled (set before spawn)
			const isRemoteSession =
				!!activeSession.sshRemoteId || !!activeSession.sessionSshRemoteConfig?.enabled;
			let newShellCwd = activeSession.shellCwd || activeSession.cwd;
			let newRemoteCwd = activeSession.remoteCwd;
			let cwdChanged = false;
			let remoteCwdChanged = false;
			if (currentMode === 'terminal') {
				const trimmedInput = effectiveInputValue.trim();
				// Get the current CWD based on whether this is a remote or local session
				const currentCwd = isRemoteSession
					? activeSession.remoteCwd ||
						activeSession.sessionSshRemoteConfig?.workingDirOverride ||
						activeSession.cwd
					: activeSession.shellCwd || activeSession.cwd;

				// Handle bare "cd" command - go to session's original directory (or remote working dir for SSH)
				if (trimmedInput === 'cd') {
					if (isRemoteSession) {
						// For remote sessions, bare cd goes to the session's configured working directory
						remoteCwdChanged = true;
						newRemoteCwd =
							activeSession.sessionSshRemoteConfig?.workingDirOverride || activeSession.cwd;
					} else {
						cwdChanged = true;
						newShellCwd = activeSession.cwd;
					}
				}
				const cdMatch = trimmedInput.match(/^cd\s+(.+)$/);
				if (cdMatch) {
					const targetPath = cdMatch[1].trim().replace(/^['"]|['"]$/g, ''); // Remove quotes
					let candidatePath: string;
					if (targetPath === '~' || targetPath.startsWith('~/')) {
						// For remote sessions, ~ should expand to session's base directory
						if (isRemoteSession) {
							const basePath =
								activeSession.sessionSshRemoteConfig?.workingDirOverride || activeSession.cwd;
							if (targetPath === '~') {
								candidatePath = basePath;
							} else {
								// ~/subpath
								const subPath = targetPath.slice(2); // Remove ~/
								candidatePath = basePath + (basePath.endsWith('/') ? '' : '/') + subPath;
							}
						} else {
							// Local: navigate to session's original directory
							if (targetPath === '~') {
								candidatePath = activeSession.cwd;
							} else {
								candidatePath =
									activeSession.cwd +
									(activeSession.cwd.endsWith('/') ? '' : '/') +
									targetPath.slice(2);
							}
						}
					} else if (targetPath.startsWith('/')) {
						// Absolute path
						candidatePath = targetPath;
					} else if (targetPath === '..') {
						// Go up one directory
						const parts = currentCwd.split('/').filter(Boolean);
						parts.pop();
						candidatePath = '/' + parts.join('/');
					} else if (targetPath.startsWith('../')) {
						// Relative path going up
						const parts = currentCwd.split('/').filter(Boolean);
						const upCount = targetPath.split('/').filter((p) => p === '..').length;
						for (let i = 0; i < upCount; i++) parts.pop();
						const remainingPath = targetPath
							.split('/')
							.filter((p) => p !== '..')
							.join('/');
						candidatePath = '/' + [...parts, ...remainingPath.split('/').filter(Boolean)].join('/');
					} else {
						// Relative path going down
						candidatePath = currentCwd + (currentCwd.endsWith('/') ? '' : '/') + targetPath;
					}

					// Verify the directory exists before updating CWD
					// Pass SSH remote ID for remote sessions - use sessionSshRemoteConfig.remoteId as fallback
					// because sshRemoteId is only set after AI agent spawns, not for terminal-only SSH sessions
					const sshIdForVerify =
						activeSession.sshRemoteId ||
						activeSession.sessionSshRemoteConfig?.remoteId ||
						undefined;
					try {
						await window.maestro.fs.readDir(candidatePath, sshIdForVerify);
						// Directory exists, update the appropriate CWD
						if (isRemoteSession) {
							remoteCwdChanged = true;
							newRemoteCwd = candidatePath;
						} else {
							cwdChanged = true;
							newShellCwd = candidatePath;
						}
					} catch {
						// Directory doesn't exist, keep the current CWD
						// The shell will show its own error message
					}
				}
			}

			updateSessionWith(resolvedSessionId, (s) => {
				// Add command to history (separate histories for AI and terminal modes).
				// What the user typed, not the chips expanded around it.
				const historyKey = currentMode === 'ai' ? 'aiCommandHistory' : 'shellCommandHistory';
				const newHistory = withRecallEntry(
					currentMode === 'ai' ? s.aiCommandHistory : s.shellCommandHistory,
					typedText
				);

				// For terminal mode (legacy), add to shellLogs
				if (currentMode !== 'ai') {
					return {
						...s,
						// TODO: Remove shellLogs once terminal tabs migration is complete
						...(!s.terminalTabs?.length && { shellLogs: [...s.shellLogs, newEntry] }),
						state: 'busy',
						busySource: currentMode,
						shellCwd: newShellCwd,
						// Update remoteCwd for SSH sessions when cd command changes directory
						...(remoteCwdChanged && newRemoteCwd && { remoteCwd: newRemoteCwd }),
						[historyKey]: newHistory,
					};
				}

				// For AI mode, add to the target tab's logs (pinned tabId or active)
				const activeTab = resolveTargetTab(s);
				if (!activeTab) {
					// No tabs exist - this is a bug, sessions must have aiTabs
					logger.error(
						'[processInput] No active tab found - session has no aiTabs, this should not happen'
					);
					return s;
				}

				// Update the active tab's logs and state to 'busy' for write-mode tracking
				// Also mark as awaitingSessionId if this is a new session (no agentSessionId yet)
				// Set thinkingStartTime on the tab for accurate elapsed time tracking (especially for parallel tabs)
				const isNewSession = !activeTab.agentSessionId;
				const updatedAiTabs = s.aiTabs.map((tab) =>
					tab.id === activeTab.id
						? {
								...tab,
								logs: [...tab.logs, newEntry],
								state: 'busy' as const,
								thinkingStartTime: Date.now(),
								// Codify the provider for this turn. The spawn below reads the
								// session's provider as it stands right now, and changing the
								// provider while this turn runs must not retarget it - so record
								// who owns the turn and let late events resolve back to this
								// provider instead of whatever the agent is configured with by
								// the time they land. The model and effort are frozen here for
								// the same reason - the transcript attributes each response to
								// the configuration it actually ran under.
								...codifyTurnSettings(tab, s),
								// Mark this tab as awaiting session ID so we can assign it correctly
								// when the session ID comes back (prevents cross-tab assignment)
								awaitingSessionId: isNewSession ? true : tab.awaitingSessionId,
								// Clear any prior tab-level agent error so a late onAgentError
								// event for the dead PID can't keep the session pinned to 'error'
								// and hide the thinking pill on retry
								agentError: undefined,
							}
						: tab
				);

				const autoConversationTitle =
					currentMode === 'ai' && isConversationSession(s) && isDefaultConversationName(s.name)
						? deriveConversationTitle(
								effectiveInputValue,
								useSessionStore.getState().sessions,
								s.id
							)
						: null;

				return {
					...s,
					...(autoConversationTitle ? { name: autoConversationTitle } : {}),
					...(isArchivedConversation(s) ? { archivedAt: undefined } : {}),
					state: 'busy',
					busySource: currentMode,
					thinkingStartTime: Date.now(),
					currentCycleTokens: 0,
					// Context usage is now exclusively updated from agent-reported usage stats
					// Remove artificial +5 increment that was causing erroneous 100% detection
					shellCwd: newShellCwd,
					[historyKey]: newHistory,
					aiTabs: updatedAiTabs,
					// Clear session-level error fields so `state === 'error' && agentError`
					// branches (useAgentListeners onExit/onAgentError) can't override the
					// fresh busy transition and suppress the thinking pill on retry
					agentError: undefined,
					agentErrorTabId: undefined,
					agentErrorPaused: false,
				};
			});

			// If directory changed, check if new directory is a Git repository
			// For remote sessions, check remoteCwd; for local sessions, check shellCwd
			if (cwdChanged || remoteCwdChanged) {
				(async () => {
					const cwdToCheck = remoteCwdChanged && newRemoteCwd ? newRemoteCwd : newShellCwd;
					// Use sessionSshRemoteConfig.remoteId as fallback for terminal-only SSH sessions
					const sshIdForGit =
						activeSession.sshRemoteId ||
						activeSession.sessionSshRemoteConfig?.remoteId ||
						undefined;
					const isGitRepo = await gitService.isRepo(cwdToCheck, sshIdForGit);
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

			// Broadcast user input to web clients so they stay in sync
			// Use effectiveInputValue (without nudge) since nudge should be hidden from UI
			window.maestro.process.broadcastUserInput(userInputBroadcast).catch((error) => {
				logger.error('[processInput] Failed to broadcast user input:', undefined, error);
			});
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

			// Desktop already took an AI draft; remote clients clear only the
			// submitted draft, not input typed or selected while readiness was pending.
			// A send that did not come from the composer leaves it alone (the AI path's
			// clearComposer() already returns early for one).
			if (currentMode === 'ai') {
				clearComposerUnlessTaken();
			} else if (isComposerSubmit) {
				setInputValue('');
				if (!usingOverrideImages) setStagedImages([]);
				syncTerminalInputToSession('');
				if (inputRef.current) inputRef.current.style.height = 'auto';
			}

			// Write to the appropriate process based on inputMode
			// Each session has TWO processes: AI agent and terminal
			const targetPid = currentMode === 'ai' ? activeSession.aiPid : activeSession.terminalPid;
			// For batch mode (Claude), include tab ID in session ID to prevent process collision
			// This ensures each tab's process has a unique identifier
			// `targetTabId` is the tab pinned at submit time, so it stands in for
			// main's `activeTabForSpawn` and survives a mid-send tab switch.
			const isForceParallel = resolveForceParallel(options?.forceParallel);
			const targetSessionId =
				currentMode === 'ai'
					? `${activeSession.id}-ai-${targetTabId || 'default'}`
					: `${activeSession.id}-terminal`;

			// Check if this is an AI agent in batch mode
			// Batch mode agents spawn a new process per message rather than writing to stdin
			const isBatchModeAgent =
				currentMode === 'ai' && hasCapabilityCached(activeSession.toolType, 'supportsBatchMode');

			if (isForceParallel) {
				logger.info('[ForcedParallel] Reached spawn path:', undefined, {
					targetSessionId,
					isBatchModeAgent,
					toolType: activeSession.toolType,
				});
			}

			// The one QueuedItem shape for this send. Used twice: as the Agent
			// Resilience snapshot taken before the spawn, and as the item put back on the
			// queue if the spawn collides with a live turn. Both must describe the same
			// message - the raw text the user typed (no nudge, which processQueuedItem
			// does not add either), its images, and the turn settings frozen at send.
			const buildComposerQueuedItem = (
				tabId: string,
				tab: AITab | undefined,
				session: Session
			): QueuedItem => ({
				id: generateId(),
				timestamp: Date.now(),
				tabId,
				type: 'message',
				querySource,
				text: effectiveInputValue,
				images: [...effectiveImages],
				...designPickFields,
				tabName: tab ? getTabDisplayName(tab) : undefined,
				readOnlyMode: isReadOnlyEntry,
				...(isForceParallel && { forceParallel: true }),
				...queuedMentionFields(crossAgentMentionPlan),
				turnSettings: captureQueuedTurnSettings(tab, session),
				...(crewDraftPreamble ? { agentContext: crewDraftPreamble } : {}),
			});

			if (isBatchModeAgent) {
				// Batch mode: Spawn new agent process with prompt
				(async () => {
					let claimedProviderHandoff: NonNullable<AITab['pendingProviderHandoff']> | undefined;
					try {
						// Read mutable session fields FIRST so agent config lookup and spawn
						// always use one consistent provider snapshot (never mixing old and new
						// toolType if an inline CLI switch raced with Enter).
						const freshSession =
							getSessionById(resolvedSessionId) ??
							sessionsRef.current.find((s) => s.id === resolvedSessionId);
						if (!freshSession) throw new Error('Session not found');

						const agent = await window.maestro.agents.get(freshSession.toolType);
						if (!agent) throw new Error(`${freshSession.toolType} agent not found`);

						const freshActiveTab = resolveTargetTab(freshSession);
						if (!freshActiveTab) throw new Error('Target tab not found');

						// Use the target tab's agentSessionId (not the deprecated session-level one)
						const tabAgentSessionId = freshActiveTab?.agentSessionId;

						if (
							!tabAgentSessionId &&
							freshActiveTab?.logs &&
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

						// Check CURRENT session's Auto Run state (not any session's) and respect worktree bypass.
						// Force Send (Cmd+Shift+Enter / the Force Send button on a queued item) is an
						// explicit override - skip the Auto Run gate, but still honor the tab's own
						// readOnlyMode setting.
						const currentSessionBatchState = getBatchState(resolvedSessionId);
						const isAutoRunReadOnly =
							currentSessionBatchState.isRunning &&
							!currentSessionBatchState.worktreeActive &&
							!isForceParallel;
						const isReadOnly =
							isAutoRunReadOnly ||
							freshActiveTab?.readOnlyMode === true ||
							freshActiveTab?.permissionMode === 'readonly';
						const effectivePermissionMode = isReadOnly
							? 'readonly'
							: resolveTabPermissionMode(freshActiveTab);

						// For read-only mode, filter out any YOLO/skip-permissions flags from base args
						// (they would override the read-only mode we're requesting)
						const baseArgs = agent.args ?? [];
						const spawnArgs = isReadOnly ? filterYoloArgs(baseArgs, agent) : [...baseArgs];

						// Use agent.path (full path) if available, otherwise fall back to agent.command
						const commandToUse = agent.path || agent.command;
						if (!commandToUse) {
							throw new Error(`${freshSession.toolType} agent has no command configured`);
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
						let effectivePrompt: string;
						if (hasImages && hasNoText) {
							const imagePromptWithCrew = crewDraftPreamble
								? prependCrewDraftPreamble(DEFAULT_IMAGE_ONLY_PROMPT, crewDraftPreamble)
								: DEFAULT_IMAGE_ONLY_PROMPT;
							effectivePrompt =
								nudgeMessage && currentMode === 'ai'
									? `${imagePromptWithCrew}\n\n---\n\n${nudgeMessage}`
									: imagePromptWithCrew;
						} else {
							effectivePrompt = capturedInputValue;
						}

						// Prefix new session message if present (only for the first message in a new session)
						effectivePrompt = prependNewSessionMessageOnFirstTurn(
							effectivePrompt,
							freshSession.newSessionMessage,
							tabAgentSessionId
						);

						// For read-only mode, append instruction to return plan in response instead of writing files
						if (isReadOnly) {
							effectivePrompt +=
								'\n\n---\n\nIMPORTANT: You are in read-only/plan mode. Do NOT write a plan file. Instead, return your plan directly to the user in beautiful markdown formatting.';
						}

						// Check for pending merged context (merge, Send to Agent, recovery)
						// and destination-bound inline CLI handoff context.
						if (freshActiveTab) {
							effectivePrompt = takePendingMergedContext(
								resolvedSessionId,
								freshActiveTab.id,
								effectivePrompt
							);
							const handoffResult = takePendingProviderHandoff(
								resolvedSessionId,
								freshActiveTab.id,
								freshSession.toolType,
								effectivePrompt
							);
							effectivePrompt = handoffResult.prompt;
							claimedProviderHandoff = handoffResult.claimed;
						}

						// A mid-message @mention is being answered by the consulted agent
						// in parallel (work without finishing, wait for the reply its
						// consult hold will deliver), or is handed this turn's answer when
						// it ends (write an answer that stands alone). Tell this turn which.
						effectivePrompt = withMentionTurnNotes(effectivePrompt, mentionDispatch);

						// Prepare Maestro system prompt. Always send it; the main-process handler
						// decides how to deliver it based on agent capabilities:
						//  - Native --append-system-prompt agents (e.g. Claude Code): re-send every
						//    invocation - the flag isn't persisted into the session transcript.
						//  - Fallback-embed agents (e.g. Copilot-CLI, Codex): embed only on first
						//    turn; on resume the prompt is already in the transcript.
						const appendSystemPrompt = await prepareMaestroSystemPrompt({
							session: freshSession,
							activeTabId: targetTabId,
						});

						// Agent Resilience: snapshot the prompt BEFORE spawning. This path does
						// not go through agentStore.processQueuedItem, so without this a limit
						// or overload hit on a message typed into an idle tab had nothing to
						// resend: scheduleRetryForError logged "No prompt snapshot to resend"
						// and the retry loop never started. The error can arrive before the
						// spawn promise settles, so this cannot wait until after the await.
						noteDirectDispatch(
							resolvedSessionId,
							buildComposerQueuedItem(freshActiveTab.id, freshActiveTab, freshSession)
						);

						// Spawn agent with generic config - the main process will use agent-specific
						// argument builders (resumeArgs, readOnlyArgs, etc.) to construct the final args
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
							// Generic spawn options - main process builds agent-specific args
							agentSessionId: tabAgentSessionId ?? undefined,
							readOnlyMode: isReadOnly,
							permissionMode: effectivePermissionMode,
							// Per-session config overrides (if set)
							sessionCustomPath: freshSession.customPath,
							sessionCustomArgs: freshSession.customArgs,
							sessionAdditionalDirectories: freshSession.additionalDirectories,
							sessionCustomEnvVars: freshSession.customEnvVars,
							sessionCustomModel: freshActiveTab?.customModel ?? freshSession.customModel,
							sessionCustomEffort: freshActiveTab?.customEffort ?? freshSession.customEffort,
							sessionCustomContextWindow: freshSession.customContextWindow,
							// Per-session SSH remote config (takes precedence over agent-level SSH config)
							sessionSshRemoteConfig: freshSession.sessionSshRemoteConfig,
							codexTransport: freshSession.codexTransport,
						});
						// A spawn refused before it starts (an SSH remote that does not
						// resolve) has no process, so no exit will settle the tab: it
						// stayed Thinking until Stop. The catch below settles it with
						// the refusal as an error entry.
						if (spawnResult?.success === false) {
							throw new Error(spawnResult.error ?? 'Agent spawn was refused');
						}
					} catch (error) {
						if (targetTabId) {
							restorePendingProviderHandoff(resolvedSessionId, targetTabId, claimedProviderHandoff);
						}
						// The bridge refused the send locally while it reconnects: the host
						// never received it, so it is held, not failed. It goes back on the
						// queue in the "waiting for connection" state the probe-failure path
						// already uses, and the reconnect reconcile releases it to drain.
						// No red entry, and the tab settles: nothing spawned, so nothing is
						// Thinking. An `unknown` submission (sent, no answer) is never
						// replayed: it falls through to the error below.
						if (isBridgeNotSentError(error)) {
							logger.info(
								'[processInput] Send not submitted while the bridge reconnects; queued until reconnected'
							);
							updateSessionWith(resolvedSessionId, (s) => {
								const heldTabId = targetTabId ?? s.activeTabId;
								const heldTab = s.aiTabs?.find((tab) => tab.id === heldTabId);
								const held: QueuedItem = {
									...buildComposerQueuedItem(heldTabId, heldTab, s),
									waitingForConnection: true,
								};
								return settleTabThinkingState(
									{
										...s,
										// The queued item draws its own card when it runs; keeping
										// this one would show the message twice.
										aiTabs: s.aiTabs.map((tab) =>
											tab.id === heldTabId
												? { ...tab, logs: tab.logs.filter((log) => log.id !== newEntry.id) }
												: tab
										),
										executionQueue: [...dropConsultHold(s.executionQueue, heldTabId), held],
									},
									heldTabId
								);
							});
							requestWebBridgeReconcile();
							return;
						}
						logger.error('Failed to spawn agent batch process:', undefined, error);
						// "Agent process already running" is a COLLISION, not an outcome:
						// this dispatch arrived while the tab was already mid-turn. The
						// provider never saw the message and nothing about it is wrong, so
						// it goes back on the queue and drains when the live turn ends.
						// Dropping it is how one stalled phone socket destroyed 34 of 35
						// messages and left only red system lines behind. Same rule
						// agentStore.processQueuedItem already follows for the queue path.
						const isSpawnCollision = isAgentAlreadyRunningError(error);
						const errorLog: LogEntry = {
							id: generateId(),
							timestamp: Date.now(),
							source: 'system',
							text: `Error: Failed to spawn agent process - ${(error as Error).message}`,
						};
						updateSessionWith(resolvedSessionId, (s) => {
							const errorTabId = targetTabId ?? s.activeTabId;
							const errorTab = s.aiTabs?.find((tab) => tab.id === errorTabId);
							// This turn never started, so the consult hold it placed has no
							// answer to finish. Left in place it would later run a
							// continuation for a message the agent never received.
							const executionQueue = dropConsultHold(s.executionQueue, errorTabId);
							// A collision means the tab is BUSY with somebody else's turn.
							// Clearing its state told every busy-based rule in the app that
							// the agent was free while a live process kept streaming into
							// it: the thinking pill stopped, and the queue drained straight
							// into the same wall. Leave a colliding tab exactly as it is -
							// only a real spawn failure, where nothing is running, resets
							// it and writes the error the user can act on.
							if (isSpawnCollision) {
								const requeued = buildComposerQueuedItem(errorTabId, errorTab, s);
								return { ...s, executionQueue: [...executionQueue, requeued] };
							}
							// Settle the target tab and add the error log; another tab
							// mid-turn keeps the agent busy.
							return settleTabThinkingState(
								{
									...s,
									aiTabs: s.aiTabs.map((tab) =>
										tab.id === errorTabId ? { ...tab, logs: [...tab.logs, errorLog] } : tab
									),
									executionQueue,
								},
								errorTabId
							);
						});
					}
				})();
			} else if (currentMode === 'terminal') {
				// Intercept "clear" command to clear shell logs instead of sending to shell
				const trimmedCommand = capturedInputValue.trim();
				if (trimmedCommand === 'clear') {
					updateSessionWith(resolvedSessionId, (s) => ({
						...settleAgentStateFromTabs(s),
						shellLogs: [],
					}));
					return;
				}

				// Terminal mode: Use runCommand for clean stdout/stderr capture (no PTY noise)
				// This spawns a fresh shell with -l -c to run the command, ensuring aliases work
				// When SSH is enabled for the session, the command runs on the remote host
				// For SSH sessions, use remoteCwd (updated by cd commands); for local, use shellCwd
				const isRemote =
					!!activeSession.sshRemoteId || !!activeSession.sessionSshRemoteConfig?.enabled;
				const commandCwd = isRemote
					? activeSession.remoteCwd ||
						activeSession.sessionSshRemoteConfig?.workingDirOverride ||
						activeSession.cwd
					: activeSession.shellCwd || activeSession.cwd;
				window.maestro.process
					.runCommand({
						sessionId: activeSession.id, // Plain session ID (not suffixed)
						command: capturedInputValue,
						cwd: commandCwd,
						// Pass SSH config if the session has SSH enabled
						sessionSshRemoteConfig: activeSession.sessionSshRemoteConfig,
					})
					.catch((error) => {
						logger.error('Failed to run command:', undefined, error);
						updateSessionWith(resolvedSessionId, (s) => ({
							...settleAgentStateFromTabs(s),
							// TODO: Remove shellLogs once terminal tabs migration is complete
							...(!s.terminalTabs?.length && {
								shellLogs: [
									...s.shellLogs,
									{
										id: generateId(),
										timestamp: Date.now(),
										source: 'system',
										text: `Error: Failed to run command - ${(error as Error).message}`,
									},
								],
							}),
						}));
					});
			} else if (targetPid > 0) {
				// AI mode: Write to stdin
				window.maestro.process.write(targetSessionId, capturedInputValue).catch((error) => {
					logger.error('Failed to write to process:', undefined, error);
					const errorLog: LogEntry = {
						id: generateId(),
						timestamp: Date.now(),
						source: 'system',
						text: `Error: Failed to write to process - ${(error as Error).message}`,
					};
					// Settle the active tab and add the error log; another tab mid-turn
					// keeps the agent busy.
					updateSessionWith(resolvedSessionId, (s) =>
						settleTabThinkingState(
							{
								...s,
								aiTabs: s.aiTabs.map((tab) =>
									tab.id === s.activeTabId ? { ...tab, logs: [...tab.logs, errorLog] } : tab
								),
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
