import { getAgentCommands } from '../utils/agentCommands';
import { prepareProviderTranslationForSend } from '../services/providerTranslation';
import {
	migrationHoldsTab,
	TranslationSendWaitError,
} from '../../shared/maestro-lib/translation/send';
import {
	projectTabProvider,
	resolveTabProvider,
} from '../../shared/maestro-lib/agents/providerSwap';
import {
	flushSessionPersistenceNow,
	flushSessionTranscriptNow,
} from '../services/sessionPersistenceFlush';
/**
 * agentStore - Zustand store for agent lifecycle orchestration
 *
 * This store follows the tabStore pattern: it does NOT own session-level agent
 * state (state, busySource, agentError, etc. - those stay in sessionStore).
 * Instead it provides orchestration actions that compose sessionStore mutations
 * with IPC calls for agent lifecycle management.
 *
 * Responsibilities:
 * 1. Agent detection cache - avoid repeated IPC calls for agent configs
 * 2. Error recovery actions - clearError, restart, retry, newSession, authenticate
 * 3. Agent lifecycle actions - kill, interrupt
 *
 * Can be used outside React via useAgentStore.getState().
 */

import { create } from 'zustand';
import type {
	AITab,
	Session,
	SessionState,
	AgentConfig,
	LogEntry,
	QueuedItem,
	CustomAICommand,
	SpecKitCommand,
	OpenSpecCommand,
	BmadCommand,
} from '../types';
import type {
	AgentCapabilitiesSnapshot,
	AgentCapabilitiesSnapshotMap,
} from '../../shared/agentCapabilities';
import { buildSnapshotKey } from '../../shared/agentCapabilities';
import { resolveTabPermissionMode } from '../../shared/agentMetadata';
import { prependNewSessionMessageOnFirstTurn } from '../../shared/newSessionMessage';
import { redactForModel } from '../../shared/relevantContext';
import { isAgentAlreadyRunningError } from '../../shared/processErrors';
import { isBridgeNotSentError } from '../../shared/bridgeError';
import { errorText } from '../../shared/serializeError';
import { requestWebBridgeReconcile } from '../services/webBridgeReconcile';
import { createTab, getActiveTab, markTabRunningQueuedItem } from '../utils/tabHelpers';
import { codifyQueuedTurnSettings } from '../utils/providerTabSessions';
import { isAutoModel } from '../../shared/autoModel';
import { settleAutoTurn, turnSpawnSettings } from '../services/autoTurn';
import { queuedItemRunsReadOnly } from '../../shared/queuedTurnSettings';
import { prepareMaestroSystemPrompt } from '../utils/spawnHelpers';
import { generateId } from '../utils/ids';
import { withoutDesignPickPageText } from '../utils/designModePicker';
import {
	useSessionStore,
	selectSessionById,
	consumePendingProviderHandoff,
	peekPendingProviderHandoff,
	restorePendingMergedContext,
	restorePendingProviderHandoff,
	takePendingProviderHandoff,
	mapSessionTab,
	updateSessionWith,
} from './sessionStore';
import { probeSessionAiProcesses } from '../services/process';
import { takeTurnPrompt } from '../services/turnPrompt';
// Agent Resilience: snapshot dispatched prompts for auto-retry. Import cycle
// with retryStore is safe - both sides only touch each other inside runtime
// callbacks, never at module-eval time.
import { noteDispatch } from './retryStore';
import {
	appendAgentNotes,
	turnAgentNotes,
	expandCommandArguments,
	withTurnAgentText,
} from '../../shared/maestro-lib/turns/prompt';
import {
	DEFAULT_IMAGE_ONLY_PROMPT,
	loadInputProcessingPrompts,
} from '../hooks/input/useInputProcessing';
import { substituteTemplateVariables } from '../utils/templateVariables';
import { gitService } from '../services/git';
import { hostedTargetOf, openHostedTab } from '../services/hostedTurns';
import { isQueuedItemForHost, sendTakenItemToHost } from '../services/hostedQueuedTurn';
import {
	dispatchCrossAgentMentionsForMessage,
	dispatchCrossAgentMentions,
	planCrossAgentMentions,
	withMentionTurnNotes,
	type CrossAgentMentionDispatch,
} from '../services/crossAgentMentions';
import { filterYoloArgs } from '../utils/agentArgs';
import {
	applyQueuedItemAbort,
	applyQueuedItemDispatchFailure,
	applyQueuedItemDispatch,
	applyQueuedItemRelease,
	clearSpawnCollision,
	noteSpawnCollision,
	queuedItemOwnerTabId,
	SPAWN_COLLISION_MAX_ATTEMPTS,
} from '../utils/executionQueue';
import { logger } from '../utils/logger';
import { queuedItemNamingText, requestTabAutoNameForMessage } from '../services/tabAutoNaming';
import { broadcastUserInput } from '../services/userInputBroadcast';
import { admitGrokNativeCommand, getGrokSlashCommandRefusal } from '../slashCommands';
import type { GrokAcpNativeCommandIntent } from '../../shared/maestro-lib/grok/acp-turn';
import {
	getQueuedCommandScopeRefusal,
	getQueuedCommandSelectionRefusal,
	getQueuedCommandSpawnSelection,
} from '../services/queuedPrompt';
import { getSessionSshRemoteId } from '../utils/sessionHelpers';
import { sentFromFields } from '../services/thisComputer';

// ============================================================================
// Store Types
// ============================================================================

export interface AgentStoreState {
	/** Cached agent detection results from main process */
	availableAgents: AgentConfig[];
	/** Whether agent detection has completed at least once */
	agentsDetected: boolean;
	/**
	 * Persisted capability snapshots mirrored from the main process.
	 * Key is `agentId` (local) or `agentId:remoteUuid` (SSH).
	 */
	capabilitySnapshots: AgentCapabilitiesSnapshotMap;
	/** True once `loadCapabilitySnapshots()` has fetched the initial map. */
	capabilitySnapshotsLoaded: boolean;
}

export interface AgentStoreActions {
	// === Agent Detection Cache ===

	/** Detect available agents and cache the results */
	refreshAgents: (sshRemoteId?: string) => Promise<void>;

	/** Look up a cached agent config by ID */
	getAgentConfig: (agentId: string) => AgentConfig | undefined;

	// === Capability Snapshots (status + version + last probed) ===

	/** Fetch all persisted snapshots from main and start the live subscription. */
	loadCapabilitySnapshots: () => Promise<void>;

	/** Look up a snapshot by agent id (and optional SSH remote uuid). */
	getCapabilitySnapshot: (
		agentId: string,
		remoteId?: string
	) => AgentCapabilitiesSnapshot | undefined;

	/** Request a fresh probe for one agent. Updates flow back via the event subscription. */
	reprobeAgent: (
		agentId: string,
		sshRemoteId?: string
	) => Promise<AgentCapabilitiesSnapshot | null>;

	// === Error Recovery (extracted from App.tsx) ===

	/**
	 * Clear agent error state on a session and optionally a specific tab.
	 * Resets session to idle, clears error fields, notifies main process.
	 */
	clearAgentError: (sessionId: string, tabId?: string) => void;

	/**
	 * Start a new tab in the session after an error (recovery action).
	 * Clears error and creates a fresh AI tab.
	 */
	startNewSessionAfterError: (
		sessionId: string,
		/** `tabId`: the failed tab this recovers. Left out, the one that failed last. */
		options?: { saveToHistory?: boolean; showThinking?: 'off' | 'on' | 'sticky'; tabId?: string }
	) => void;

	/**
	 * Clear error and let user retry manually (recovery action).
	 */
	retryAfterError: (sessionId: string) => void;

	/**
	 * Kill the agent process and clear error (recovery action for crashes).
	 * Agent will be respawned when user sends next message.
	 */
	restartAgentAfterError: (sessionId: string) => Promise<void>;

	/**
	 * Clear error and switch to terminal mode for re-authentication.
	 */
	authenticateAfterError: (sessionId: string, tabId?: string) => void;

	// === Queue Processing ===

	/**
	 * Process a queued item (message or command) for a session.
	 * Builds spawn config and dispatches to the agent process.
	 *
	 * Resolves `true` when something is now running that will settle this turn,
	 * and `false` when the call returned having dispatched nothing - its target
	 * tab was closed while the item waited, or the command has no definition.
	 * A caller that took the item OUT of a queue to run it has to be able to tell
	 * those apart: reading a `false` as success destroys the prompt, because
	 * nothing sent it and nothing is left holding it. Anything that DID reach a
	 * dispatch attempt and failed still throws; this is only for the paths that
	 * resolve normally having done nothing.
	 */
	processQueuedItem: (
		sessionId: string,
		item: QueuedItem,
		deps: ProcessQueuedItemDeps
	) => Promise<boolean>;

	// === Agent Lifecycle ===

	/** Kill an agent process by session ID and optional suffix */
	killAgent: (sessionId: string, suffix?: string) => Promise<void>;

	/** Send interrupt (CTRL+C) to an agent process */
	interruptAgent: (sessionId: string) => Promise<void>;
}

/**
 * Dependencies passed from App.tsx for processQueuedItem.
 * These are mutable values from hooks/refs that can't be imported directly.
 */
export interface ProcessQueuedItemDeps {
	/** Host-selected parallel reply step. Does not grant authority without live native proofs. */
	managedStepId?: string;
	conductorProfile: string;
	customAICommands: CustomAICommand[];
	speckitCommands: SpecKitCommand[];
	openspecCommands: OpenSpecCommand[];
	bmadCommands?: BmadCommand[];
	/**
	 * Checked right before the spawn, after every await that prepares it. An
	 * auto-retry resend passes "Stop has not ended me": Stop can land while the
	 * agent and system prompt load, when there is no process yet to interrupt.
	 */
	isCancelled?: () => boolean;
}

export type AgentStore = AgentStoreState & AgentStoreActions;

// ============================================================================
// Helpers
// ============================================================================

/**
 * Find a session by ID from sessionStore.
 */
function getSession(sessionId: string): Session | undefined {
	return selectSessionById(sessionId)(useSessionStore.getState());
}

/**
 * Update a specific session in sessionStore using an updater function.
 */
function updateSession(sessionId: string, updater: (s: Session) => Session): void {
	useSessionStore
		.getState()
		.setSessions((prev) => prev.map((s) => (s.id === sessionId ? updater(s) : s)));
}

// ============================================================================
// Store Implementation
// ============================================================================

/**
 * Holds the unsubscribe handle for the snapshot-updated IPC bridge so we
 * don't register multiple listeners if `loadCapabilitySnapshots()` runs
 * more than once (e.g. during hot reload).
 */
let snapshotUnsubscribe: (() => void) | null = null;
// Different drain callers may enter before the owner IPC acknowledges submission.
const pendingPlainQueueDispatches = new Set<string>();

/**
 * Put a queued message that did not start back in the queue: runnable after a collision, waiting
 * after a bridge that was away, else held with the reason in the transcript.
 */
function holdFailedDispatch(
	sessionId: string,
	item: QueuedItem,
	error: unknown,
	opts: {
		/** A process still owns the tab, so it stays busy. */
		collision: boolean;
		/** The next drain sends it again: no error line, and not held. */
		transient?: boolean;
		notSent: boolean;
		amend?: (recovered: Session) => Session;
	}
): void {
	const retries = opts.transient || opts.notSent;
	const errorLogEntry: LogEntry = {
		id: generateId(),
		timestamp: Date.now(),
		source: 'error',
		text: `Error: Failed to send queued ${item.type} - ${errorText(error)}. The message is held in the queue.`,
	};
	updateSessionWith(sessionId, (s) => {
		const failed = applyQueuedItemDispatchFailure(s, retries ? item : { ...item, paused: true }, {
			collision: opts.collision,
			waitForConnection: opts.notSent,
		});
		const recovered = opts.amend?.(failed) ?? failed;
		if (retries) return recovered;
		const withError = (tab: AITab): AITab =>
			tab.id === item.tabId ? { ...tab, logs: [...tab.logs, errorLogEntry] } : tab;
		if (recovered.aiTabs?.some((tab) => tab.id === item.tabId))
			return { ...recovered, aiTabs: recovered.aiTabs.map(withError) };
		// A closed tab's queued work dispatches from orphanedThinkingTabs: its record keeps the
		// refusal too (CodeRabbit on #2204).
		if (recovered.orphanedThinkingTabs?.some((tab) => tab.id === item.tabId))
			return { ...recovered, orphanedThinkingTabs: recovered.orphanedThinkingTabs.map(withError) };
		logger.error('[processQueuedItem error] Target tab not found - error log dropped', undefined, {
			sessionId,
			tabId: item.tabId,
		});
		return recovered;
	});
}

export const useAgentStore = create<AgentStore>()((set, get) => ({
	// --- State ---
	availableAgents: [],
	agentsDetected: false,
	capabilitySnapshots: {},
	capabilitySnapshotsLoaded: false,

	// --- Actions ---

	refreshAgents: async (sshRemoteId?) => {
		// Always flip `detected` true so the pickers never get stuck on "Loading…"
		// when the IPC call rejects. Errors still bubble up for Sentry.
		try {
			const agents = await window.maestro.agents.detect(sshRemoteId);
			set({ availableAgents: agents });
		} finally {
			set({ agentsDetected: true });
		}
	},

	getAgentConfig: (agentId) => {
		return get().availableAgents.find((a) => a.id === agentId);
	},

	loadCapabilitySnapshots: async () => {
		// Always flip `loaded` true so the UI never gets stuck on "Loading…"
		// when the IPC call rejects (renderer disposal, main-process crash).
		// Errors still bubble up so Sentry / ErrorBoundary can record them.
		try {
			const snapshots = await window.maestro.agents.getAllSnapshots();
			set({ capabilitySnapshots: snapshots, capabilitySnapshotsLoaded: true });
		} catch (err) {
			set({ capabilitySnapshotsLoaded: true });
			throw err;
		}

		// Wire the live update subscription exactly once. Subsequent calls
		// (e.g. across hot reloads) reuse the existing listener; calling
		// `removeListener` from a previous closure handles renderer reloads.
		if (snapshotUnsubscribe) {
			snapshotUnsubscribe();
			snapshotUnsubscribe = null;
		}
		snapshotUnsubscribe = window.maestro.agents.onSnapshotUpdated((payload) => {
			const current = get().capabilitySnapshots;
			const next = { ...current };
			if (payload.snapshot === null) {
				delete next[payload.key];
			} else {
				next[payload.key] = payload.snapshot;
			}
			set({ capabilitySnapshots: next });
		});
	},

	getCapabilitySnapshot: (agentId, remoteId) => {
		// Delegate to the shared key builder so this never drifts from the
		// main-process snapshot store's key format.
		return get().capabilitySnapshots[buildSnapshotKey(agentId, remoteId)];
	},

	reprobeAgent: async (agentId, sshRemoteId) => {
		return window.maestro.agents.reprobe(agentId, sshRemoteId);
	},

	clearAgentError: (sessionId, tabId?) => {
		const session = getSession(sessionId);
		const clearsSessionError =
			!tabId || !session?.agentErrorTabId || session.agentErrorTabId === tabId;
		const targetTabId = tabId ?? session?.agentErrorTabId;
		const remainingErrorTab = session?.aiTabs.find(
			(tab) => tab.id !== targetTabId && tab.agentError
		);
		updateSession(sessionId, (s) => {
			const targetTabId = tabId ?? s.agentErrorTabId;
			const updatedAiTabs = targetTabId
				? s.aiTabs.map((tab) => (tab.id === targetTabId ? { ...tab, agentError: undefined } : tab))
				: s.aiTabs;
			// Resolving one provider outage cannot release another tab's pause.
			if (!clearsSessionError) {
				return { ...s, aiTabs: updatedAiTabs };
			}
			if (remainingErrorTab) {
				return {
					...s,
					aiTabs: updatedAiTabs,
					agentError: remainingErrorTab.agentError,
					agentErrorTabId: remainingErrorTab.id,
					agentErrorPaused: true,
					state: 'error' as SessionState,
				};
			}
			// Clearing the error must not claim the AGENT is idle while one of its
			// tabs is still mid-turn. A re-authentication resumes blocked agents one
			// after another (see `resolveAuthOutage`), so this runs while an earlier
			// tab's replayed turn is already on the wire - and overwriting the busy
			// state there hides the Thinking pill for live work and tells the queue
			// recovery pass the agent is free. A terminal command holds no AI tab, so its busy
			// state is read from the session.
			const stillBusy =
				(s.state === 'busy' && s.busySource === 'terminal') ||
				updatedAiTabs.some((tab) => tab.state === 'busy') ||
				!!s.orphanedThinkingTabs?.some((tab) => tab.state === 'busy');
			return {
				...s,
				agentError: undefined,
				agentErrorTabId: undefined,
				agentErrorPaused: false,
				// Either way the session leaves 'error': the busy branch reports the
				// work that is genuinely running, the idle branch the absence of any.
				...(stillBusy
					? {
							state: 'busy' as SessionState,
							busySource: s.busySource ?? 'ai',
							thinkingStartTime: s.thinkingStartTime ?? Date.now(),
						}
					: { state: 'idle' as SessionState }),
				aiTabs: updatedAiTabs,
			};
		});
		if (!clearsSessionError || remainingErrorTab) return;
		// Close the agent error modal if open
		window.maestro.agentError.clearError(sessionId).catch((err) => {
			logger.error('Failed to clear agent error:', undefined, err);
		});
	},

	startNewSessionAfterError: (sessionId, options?) => {
		const session = getSession(sessionId);
		if (!session) return;

		// Clear the error state
		get().clearAgentError(sessionId, options?.tabId);

		// A hosted agent's tabs live on its host: the host opens the new tab, as New Tab does, with
		// the same Save to History and thinking a local new tab gets here.
		if (hostedTargetOf(session)) {
			void openHostedTab(session, {
				fields: {
					...(options?.saveToHistory !== undefined ? { saveToHistory: options.saveToHistory } : {}),
					...(options?.showThinking !== undefined ? { showThinking: options.showThinking } : {}),
				},
			});
			return;
		}

		// Create a new tab in the session
		updateSession(sessionId, (s) => {
			const result = createTab(s, {
				saveToHistory: options?.saveToHistory,
				showThinking: options?.showThinking,
			});
			if (!result) return s;
			return result.session;
		});
	},

	retryAfterError: (sessionId) => {
		get().clearAgentError(sessionId);
	},

	restartAgentAfterError: async (sessionId) => {
		const session = getSession(sessionId);
		if (!session) return;

		// Turns run per tab (`{id}-ai-{tabId}`), so the bare `{id}-ai` this used to
		// kill matched nothing and a hung turn survived the restart. Restart the
		// tab that failed; another tab's healthy turn is left alone. Read before
		// clearing the error, which drops `agentErrorTabId`.
		const errorTabId = session.agentErrorTabId;

		// Clear the error state
		get().clearAgentError(sessionId);

		// Kill any existing AI process
		try {
			await window.maestro.process.kill(
				errorTabId ? `${sessionId}-ai-${errorTabId}` : `${sessionId}-ai`
			);
		} catch {
			// Process may not exist
		}
	},

	authenticateAfterError: (sessionId, tabId) => {
		const session = getSession(sessionId);
		if (!session) return;

		// The login itself runs in the re-authentication modal (opened by the
		// caller), so this only has to clear the error and select the agent whose
		// provider failed - switching the agent into terminal mode would leave the
		// user in a shell they never asked for once the modal closes.
		get().clearAgentError(sessionId, tabId);
		useSessionStore.getState().setActiveSessionId(sessionId);
	},

	processQueuedItem: async (sessionId, item, deps) => {
		const managedQueue = !!item.pendingAdmissionId;
		if (managedQueue && item.admissionRelease && !deps.managedStepId) return false; // native in-flight/Unknown barrier, never resend
		let session = getSession(sessionId);
		if (!session) {
			logger.error('[processQueuedItem] Session not found:', undefined, sessionId);
			return false;
		}

		if (
			managedQueue &&
			!deps.managedStepId &&
			session.executionQueue.some((row) => row.id === item.id && row.admissionRelease)
		)
			return false;
		if (migrationHoldsTab(session, item.tabId)) {
			// Every drain holds such an item before it dequeues (`isQueuedItemTargetBusy`). A path
			// that took it anyway (Force Send) puts it back as it was: it runs once the migration
			// settles. A managed admission was never dequeued.
			if (!managedQueue)
				updateSessionWith(sessionId, (s) => {
					const recovered = applyQueuedItemDispatchFailure(s, item, { collision: false });
					return {
						...recovered,
						executionQueue: recovered.executionQueue.map((queued) =>
							queued.id === item.id ? { ...queued, paused: item.paused } : queued
						),
					};
				});
			return false;
		}

		// A hosted agent's turns run on its Federation host, and main refuses a spawn here. Whatever
		// queued this item (a snooze, a review, a web client, one left from before the move), it goes
		// to the host the way the composer's send does, releasing the tab the dequeue marked running
		// (the host's update draws the turn). Its `@mentions` consult from here, as below.
		if (isQueuedItemForHost(session, item)) return sendTakenItemToHost(sessionId, item);

		// Find the TARGET tab for this queued item (NOT the active tab!)
		// The item carries its intended tabId from when it was queued. A tab that
		// was closed while it still had queued work lives on in orphanedThinkingTabs
		// (fire-and-forget background send), so it is also a valid target - look
		// there before deciding the tab is truly gone.
		const tabByItemId =
			session.aiTabs.find((tab) => tab.id === item.tabId) ||
			session.orphanedThinkingTabs?.find((tab) => tab.id === item.tabId);

		if (!tabByItemId && item.tabId) {
			logger.warn(
				'[processQueuedItem] Target tab was deleted after queueing. Aborting to prevent executing on wrong tab.',
				undefined,
				{ sessionId, itemTabId: item.tabId }
			);
			// Release the tab the dequeue marked, unless a live turn owns it (a
			// read-only or forced-parallel item can land beside one).
			const ownerTabId = queuedItemOwnerTabId(session, item);
			const ownerRunning = ownerTabId
				? (await probeSessionAiProcesses(sessionId, ownerTabId)).targetTabActive
				: false;
			updateSessionWith(sessionId, (s) =>
				applyQueuedItemAbort(
					item.type === 'command' && (s.toolType === 'grok' || item.commandScope)
						? applyQueuedItemDispatchFailure(s, { ...item, paused: true }, { collision: true })
						: s,
					item,
					ownerRunning ? undefined : ownerTabId
				)
			);
			return false;
		}

		let targetTab = tabByItemId || getActiveTab(session);

		if (!targetTab) {
			logger.error(
				'[processQueuedItem] No target tab found - session has no aiTabs. Aborting spawn.',
				undefined,
				{ sessionId, itemTabId: item.tabId }
			);
			return false;
		}

		const provider = item.turnSettings?.provider ?? resolveTabProvider(targetTab, session);
		const translationTabId = targetTab.id;
		try {
			// A detached turn carries its own context, so the conversation is not translated for it.
			if (!item.crossAgentOnly && !item.detachedSession)
				await prepareProviderTranslationForSend(sessionId, targetTab.id, provider, {
					queuedItemId: item.id,
				});
			const fresh = getSession(sessionId);
			if (!fresh) throw new Error('Agent removed before sending');
			// Project the captured provider for launch only. Live defaults stay unchanged.
			const currentTab =
				fresh.aiTabs.find((tab) => tab.id === translationTabId) ??
				fresh.orphanedThinkingTabs?.find((tab) => tab.id === translationTabId);
			const projected = projectTabProvider(fresh, currentTab, provider);
			session = projected.agent;
			targetTab = projected.tab;
			if (!targetTab) throw new Error('Target tab removed before sending');
			// Projected for launch only, like the provider above: the tab keeps its session.
			if (item.detachedSession) targetTab = { ...targetTab, agentSessionId: null };
		} catch (error) {
			if (error instanceof TranslationSendWaitError) {
				const targetRunning = (await probeSessionAiProcesses(sessionId, translationTabId))
					.targetTabActive;
				updateSessionWith(sessionId, (s) => {
					const recovered = applyQueuedItemDispatchFailure(s, item, { collision: targetRunning });
					return {
						...recovered,
						executionQueue: recovered.executionQueue.map((queued) =>
							queued.id === item.id ? { ...queued, paused: item.paused } : queued
						),
					};
				});
				return false;
			}
			logger.error('[processQueuedItem] Could not prepare the tab for its send:', undefined, error);
			const notSent = isBridgeNotSentError(error);
			const recoveryItem = { ...item, tabId: translationTabId };
			holdFailedDispatch(sessionId, recoveryItem, error, { collision: false, notSent });
			if (notSent) requestWebBridgeReconcile();
			return false;
		}

		const targetSessionId = `${sessionId}-ai-${targetTab.id}`;

		// External/remote producers can bypass the composer and queue raw slash
		// text as a message. Refuse before naming, mentions, retries or spawning.
		// A command item that is none of the user's prompts is a native Grok command: it runs
		// only as the intent admitted here, against this tab's current catalog. Raw slash
		// text in a message item has no intent and is refused as before.
		let grokNativeCommand: GrokAcpNativeCommandIntent | undefined;
		const slashInput =
			item.type === 'command'
				? [item.command, item.commandArgs].filter(Boolean).join(' ')
				: item.text?.trim();
		if (session.toolType === 'grok' && slashInput?.startsWith('/')) {
			const isMaestroPrompt =
				item.type === 'command' &&
				[
					...deps.customAICommands,
					...deps.speckitCommands,
					...deps.openspecCommands,
					...(deps.bmadCommands ?? []),
				].some((command) => command.command === item.command);
			const admission = isMaestroPrompt
				? undefined
				: item.type === 'command'
					? await admitGrokNativeCommand(session, targetTab, slashInput, {
							imageCount: item.images?.length ?? 0,
						})
					: { refusal: await getGrokSlashCommandRefusal(session, targetTab, slashInput) };
			grokNativeCommand = admission?.intent;
			if (admission?.refusal) {
				const refusal = admission.refusal;
				const ownerRunning = (await probeSessionAiProcesses(sessionId, targetTab.id))
					.targetTabActive;
				updateSessionWith(sessionId, (s) =>
					applyQueuedItemAbort(s, item, ownerRunning ? undefined : targetTab.id)
				);
				useSessionStore
					.getState()
					.addLogToTab(sessionId, { source: 'error', text: refusal }, targetTab.id);
				return false;
			}
		}

		// The receipt is also checked after a provider switch, before another
		// provider could interpret this command. Held legacy items require requeue.
		const scopedCommand =
			item.type === 'command' && (session.toolType === 'grok' || !!item.commandScope);
		const settleUnsentCommand = async (refusal?: string): Promise<void> => {
			const live = getSession(sessionId);
			const ownerTabId = live && queuedItemOwnerTabId(live, item);
			const ownerRunning = ownerTabId
				? (await probeSessionAiProcesses(sessionId, ownerTabId)).targetTabActive
				: false;
			updateSessionWith(sessionId, (current) =>
				applyQueuedItemAbort(
					refusal
						? applyQueuedItemDispatchFailure(
								current,
								{ ...item, paused: true },
								{ collision: true }
							)
						: current,
					item,
					ownerRunning ? undefined : ownerTabId
				)
			);
			if (refusal)
				useSessionStore
					.getState()
					.addLogToTab(sessionId, { source: 'error', text: refusal }, item.tabId);
		};
		const refuseChangedCommand = async (): Promise<boolean> => {
			const refusal = await getQueuedCommandScopeRefusal(sessionId, item);
			if (!refusal) return false;
			await settleUnsentCommand(refusal);
			return true;
		};
		if (scopedCommand && (await refuseChangedCommand())) return false;

		// Name the tab from the message it is about to run. The composer names at
		// submit time, but `dispatch --queue`, a busy `dispatch --new-tab`, a snooze
		// wake prompt and other external producers only reach a tab through this
		// drain, so without it a tab fed only by the queue stays unnamed forever. A
		// tab that is already named (or mid-naming) is left alone by the helper's
		// guards, so composer-queued items cost nothing. Runs ahead of the mention
		// dispatch so a leading-mention (`crossAgentOnly`) item names its tab the
		// way the composer does. A released consult hold (`agentContext`) is
		// skipped: its text is Maestro's own "X replied" note, not something the
		// user asked for, and the message it continues was named when it was sent.
		const namingText = managedQueue ? undefined : queuedItemNamingText(item);
		if (namingText) {
			requestTabAutoNameForMessage(session, targetTab.id, namingText, 'queue');
		}

		// Cross-agent `@mentions` inside a QUEUED message fire HERE, as the message
		// becomes this agent's turn - not when the user typed it. Deferring is the
		// whole point: consulting at submit time pulls the mentioned agent into a
		// question that is still sitting behind other queued work.
		// When this agent answers too, the dispatch also holds the turn open until
		// the consult replies, or arms a hand-off of its answer; `mentionDispatch`
		// is what the turn's prompt has to be told about either.
		let mentionDispatch: CrossAgentMentionDispatch | undefined;
		if (!managedQueue && item.crossAgentMention && item.type === 'message' && item.text?.trim()) {
			// Resolved without the page text of the Design Mode chips the send
			// expanded in: page content must not consult an agent the user never named.
			mentionDispatch = dispatchCrossAgentMentionsForMessage(
				item.text,
				session,
				targetTab.id,
				item.images,
				{
					// Set only when another agent's `maestro-cli dispatch` queued the item:
					// the mentions in it are then that agent's consults, and spend its chain.
					consultChain: item.consultChain,
					routingOverride: item.mentionRouting,
					planText: withoutDesignPickPageText(item.text, item.designPickPageText),
					// The hold, and the turn it releases into, run on what the message was queued with.
					settings: item,
				}
			);

			// Addressed ONLY at the mentioned agent(s): the consult above IS the whole
			// dispatch. Return before spawning - and before `noteDispatch`, since there
			// is no local turn for Agent Resilience to retry. The dequeue already marked
			// this tab busy and appended the user's bubble, so release it here; nothing
			// else will, because no process is starting. Going idle with items still
			// queued is what lets the drain pick up the next one.
			if (item.crossAgentOnly) {
				useSessionStore
					.getState()
					.setSessions((prev) =>
						prev.map((s) => (s.id === sessionId ? applyQueuedItemRelease(s, targetTab.id) : s))
					);
				// The consult IS this item's dispatch, so the turn is accounted for.
				return true;
			}
		}

		// The model/effort this turn runs under were frozen when the user queued
		// it, so a queue that drains after the user switched models still spawns
		// each item on what it was queued with. Falls back to the live values only
		// for items queued before the capture existed.
		const settings = codifyQueuedTurnSettings(item, targetTab, session);
		const { turnModel, turnEffort, turnCyberAccessProgram } = settings;
		updateSessionWith(sessionId, (s) => ({
			...s,
			aiTabs: s.aiTabs.map((tab) => (tab.id === translationTabId ? { ...tab, ...settings } : tab)),
			orphanedThinkingTabs: s.orphanedThinkingTabs?.map((tab) =>
				tab.id === translationTabId ? { ...tab, ...settings } : tab
			),
		}));
		// An item on the Auto model (queued on it, or sent on it by an agent that
		// is) is settled below, inside the `try`: the tab took the turn with a
		// stamp, and the router's answer decides what this spawn launches with.
		// Read from the item's own capture, like the model and effort above, so a
		// stamp left by the turn before never speaks for an item on a named model.
		const sentOnAuto = isAutoModel(
			item.turnSettings ? item.turnSettings.model : (targetTab.customModel ?? session.customModel)
		);
		const settleAuto = (prompt: string) =>
			sentOnAuto
				? settleAutoTurn({ sessionId, tabId: targetTab.id, prompt, itemId: item.id })
				: Promise.resolve(null);

		// Agent Resilience: snapshot the exact prompt (keyed on the RESOLVED target
		// tab so it matches the error listener's tab) so it can be auto-resent if
		// this turn fails with a transient upstream error. We record the item with
		// its tabId pinned to the resolved target - `item.tabId` may be undefined
		// when the item fell back to the active tab. `crossAgentMention` is dropped:
		// the consult just fired, and an auto-retry of this turn must not re-fire it.
		if (!managedQueue)
			noteDispatch(sessionId, { ...item, tabId: targetTab.id, crossAgentMention: undefined }, deps);

		let synopsisBeforeCommand: Session['pendingAICommandForSynopsis'];
		let commandSynopsisWritten = false;
		let claimedProviderHandoff: NonNullable<AITab['pendingProviderHandoff']> | undefined;
		let claimedMergedContext: string | undefined;
		let managedProviderHandoff: NonNullable<AITab['pendingProviderHandoff']> | undefined;
		const plainQueueKey =
			managedQueue && !item.crossAgentMention ? item.pendingAdmissionId : undefined;
		if (plainQueueKey && pendingPlainQueueDispatches.has(plainQueueKey)) return false;
		if (plainQueueKey) pendingPlainQueueDispatches.add(plainQueueKey);
		try {
			// A managed spawn's prompt must equal the item text, so agent-only text (a consult's
			// replies ahead, a Federation sender's @mention notes behind) cannot ride on it.
			if (managedQueue && (item.type !== 'message' || item.agentContext || item.agentNotes))
				throw new Error('DispatchQueueRoutingUnsupported');
			if (managedQueue && item.crossAgentMention && !deps.managedStepId) {
				if (deps.isCancelled?.()) return false;
				await flushSessionPersistenceNow(useSessionStore.getState().sessions);
				const prepared = await window.maestro.crossAgent.prepareQueue({
					sourceSessionId: sessionId,
					sourceTabId: targetTab.id,
					dispatchId: item.pendingAdmissionId!,
				});
				updateSessionWith(sessionId, (s) => ({
					...s,
					executionQueue: s.executionQueue.map((row) =>
						row.id === item.id
							? { ...row, admissionRelease: { generation: prepared.generation } }
							: row
					),
				}));
				const plan = planCrossAgentMentions(item.text!, sessionId, item.mentionRouting);
				if (
					!plan ||
					plan.routing !== prepared.routing ||
					plan.targetSessionIds.length !== prepared.targetSessionIds.length ||
					plan.targetSessionIds.some((id) => !prepared.targetSessionIds.includes(id))
				)
					throw new Error('DispatchRoutingRecipientChanged');
				updateSessionWith(sessionId, (s) => {
					const current = s.executionQueue.find((row) => row.id === item.id);
					if (!current) return s;
					return {
						...applyQueuedItemRelease(applyQueuedItemDispatch(s, current), targetTab.id),
						executionQueue: s.executionQueue,
					};
				});
				const starts: Promise<void>[] = [];
				mentionDispatch = dispatchCrossAgentMentions(
					plan,
					item.text!,
					session,
					targetTab.id,
					item.images,
					{
						managedQueue: {
							dispatchId: item.pendingAdmissionId!,
							generation: prepared.generation,
							starts,
						},
						consultChain: item.consultChain,
					}
				);
				await Promise.all(starts);
				if (prepared.routing === 'only' || prepared.routing === 'consult-first') return true; // no local AgentRun, retry snapshot or spawn
			}
			// Get agent configuration for this session's tool type
			const agent = await window.maestro.agents.get(session.toolType);
			if (!agent) throw new Error(`Agent not found for toolType: ${session.toolType}`);

			// Get the TARGET TAB's agentSessionId for session continuity
			const tabAgentSessionId = targetTab.agentSessionId;
			const isReadOnly = queuedItemRunsReadOnly(item, targetTab);
			const effectivePermissionMode = isReadOnly ? 'readonly' : resolveTabPermissionMode(targetTab);

			// Filter out YOLO/skip-permissions flags when read-only mode is active
			const spawnArgs = isReadOnly
				? filterYoloArgs(agent.args || [], agent)
				: [...(agent.args || [])];

			const commandToUse = agent.path ?? agent.command ?? '';

			// Check if this is a message with images but no text
			const hasImages = item.images && item.images.length > 0;
			const hasText = item.text && item.text.trim();
			const isImageOnlyMessage = item.type === 'message' && hasImages && !hasText;

			if (item.type === 'message' && (hasText || isImageOnlyMessage)) {
				// Process a message - spawn agent with the message text.
				// Ensure prompts are loaded if an early queued send beats deferred prompt init.
				if (isImageOnlyMessage && !DEFAULT_IMAGE_ONLY_PROMPT) {
					try {
						await loadInputProcessingPrompts();
					} catch {
						// Non-fatal: fall back to current value if prompt bridge is unavailable
					}
				}
				// A detached turn is one the user was told goes out without secrets.
				const messagePrompt = isImageOnlyMessage
					? DEFAULT_IMAGE_ONLY_PROMPT
					: item.detachedSession
						? redactForModel(item.text!).text
						: item.text!;
				// `agentContext` is agent-only text the transcript never shows (a
				// released consult hold carries the replies verbatim in it), and
				// `agentNotes` (a Federation sender's `@mention` notes) goes behind.
				// `takeTurnPrompt()` lays every layer, as on a direct send.
				// A queued message that is the tab's FIRST turn opens a new provider
				// session, so it carries the New Session Message like a typed one does.
				// A message queued behind a running turn resumes, and gets nothing.
				// A managed prompt stays the exact text the host journal holds, so it
				// carries neither the nudge nor the read-only instruction.
				let effectivePrompt: string;
				if (managedQueue) {
					const baseManagedPrompt = prependNewSessionMessageOnFirstTurn(
						messagePrompt,
						session.newSessionMessage,
						tabAgentSessionId
					);
					const peeked = peekPendingProviderHandoff(
						sessionId,
						targetTab.id,
						session.toolType,
						baseManagedPrompt
					);
					effectivePrompt = peeked.prompt;
					managedProviderHandoff = peeked.claimed;
				} else if (item.detachedSession) {
					// Context waiting for the tab's own model stays for the tab's own model.
					effectivePrompt = prependNewSessionMessageOnFirstTurn(
						withTurnAgentText(messagePrompt, { agentContext: item.agentContext }),
						session.newSessionMessage,
						null
					);
				} else {
					const handoffResult = takeTurnPrompt({
						sessionId,
						tabId: targetTab.id,
						toolType: session.toolType,
						text: messagePrompt,
						agentContext: item.agentContext,
						nudgeMessage: item.automated ? undefined : session.nudgeMessage,
						newSessionMessage: session.newSessionMessage,
						agentSessionId: tabAgentSessionId,
						readOnly: isReadOnly,
					});
					claimedProviderHandoff = handoffResult.claimed;
					claimedMergedContext = handoffResult.mergedContext;
					effectivePrompt = appendAgentNotes(
						withMentionTurnNotes(handoffResult.prompt, mentionDispatch),
						turnAgentNotes(item)
					);
				}

				// NOTE: The user-visible log entry for this message is appended by the
				// caller that dequeued the item (e.g. useAgentListeners onExit,
				// useInterruptHandler, useQueueProcessing.dispatchQueuedItem,
				// handleQuickActionsDebugReleaseQueuedItem) so it lands atomically with
				// the dequeue/state-busy transition. Adding it here too would duplicate.

				// The router judges the message itself, without the consult replies
				// and merged context folded in around it above. A tier target that
				// cannot be used throws, and the catch below holds the item.
				const [appendSystemPrompt, autoLaunch] = await Promise.all([
					prepareMaestroSystemPrompt({
						session,
						activeTabId: targetTab.id,
						consultChain: item.consultChain,
					}),
					settleAuto(messagePrompt),
				]);

				logger.info('[processQueuedItem] Spawning agent with queued message:', undefined, {
					sessionId: targetSessionId,
					toolType: session.toolType,
					prompt: effectivePrompt,
					promptLength: effectivePrompt?.length,
					hasAgentSessionId: !!tabAgentSessionId,
					agentSessionId: tabAgentSessionId,
					hasAppendSystemPrompt: !!appendSystemPrompt,
					isReadOnly,
					argsLength: spawnArgs.length,
					args: spawnArgs,
				});

				if (deps.isCancelled?.()) {
					restorePendingProviderHandoff(sessionId, targetTab.id, claimedProviderHandoff);
					restorePendingMergedContext(sessionId, targetTab.id, claimedMergedContext);
					updateSessionWith(sessionId, (s) => applyQueuedItemRelease(s, targetTab.id));
					return false;
				}
				if (managedQueue && !item.crossAgentMention) {
					// Submit the canonical queue card without starting the turn or releasing
					// its admission hold. Repeated drains reuse this exact boundary; only
					// the host journal may reconcile an uncertain previous start.
					updateSessionWith(sessionId, (s) => {
						const current = s.executionQueue.find((row) => row.id === item.id);
						if (!current || current.pendingAdmissionId !== item.pendingAdmissionId) return s;
						return {
							...s,
							aiTabs: mapSessionTab(s.aiTabs, targetTab.id, (tab) =>
								tab.logs.some((log) => log.queuedItemId === item.id && log.source === 'user')
									? tab
									: { ...tab, logs: markTabRunningQueuedItem(tab, current, s).logs }
							),
						};
					});
				}
				const boundaryEntry = getSession(sessionId)
					?.aiTabs.find((tab) => tab.id === targetTab.id)
					?.logs.slice()
					.reverse()
					.find((log) => log.source === 'user' && log.queuedItemId === item.id);
				const transcriptBoundaryId = boundaryEntry?.id;
				if (managedQueue) {
					await flushSessionPersistenceNow(useSessionStore.getState().sessions);
					if (!item.crossAgentMention) {
						if (!transcriptBoundaryId) throw new Error('DispatchTranscriptBoundaryUnavailable');
						await flushSessionTranscriptNow(sessionId, targetTab.id, transcriptBoundaryId);
					}
					if (deps.isCancelled?.()) return false;
				}
				// The message starts its turn now: this host's other windows and its Federation clients
				// draw it at once, as a composer send is announced, not when the answer comes back.
				if (boundaryEntry) {
					broadcastUserInput(
						{
							sessionId,
							tabId: targetTab.id,
							inputMode: 'ai',
							entry: { ...boundaryEntry, source: 'user' },
						},
						'[processQueuedItem] Failed to broadcast user input:'
					);
				}
				const spawnResult = await window.maestro.process.spawn({
					transcriptBoundaryId,
					...(managedQueue
						? {
								pianolaDispatchId: item.pendingAdmissionId,
								pianolaQueueItemId: item.id,
								...(deps.managedStepId ? { pianolaQueueStepId: deps.managedStepId } : {}),
							}
						: {}),
					sessionId: targetSessionId,
					queueItemId: item.id,
					querySource: item.querySource,
					toolType: session.toolType,
					cwd: session.cwd,
					command: commandToUse,
					args: spawnArgs,
					prompt: effectivePrompt,
					images: hasImages ? item.images : undefined,
					appendSystemPrompt,
					agentSessionId: tabAgentSessionId ?? undefined,
					readOnlyMode: isReadOnly,
					// A Sketch Book restricted turn: main swaps in the provider's
					// sketch recipe for its read-only args (sketch-restricted-launch.ts).
					...(isReadOnly && item.sketchRestricted === true ? { sketchRestricted: true } : {}),
					permissionMode: effectivePermissionMode,
					sessionCustomPath: session.customPath,
					sessionCustomArgs: session.customArgs,
					sessionAdditionalDirectories: session.additionalDirectories,
					sessionCustomEnvVars: session.customEnvVars,
					...turnSpawnSettings(autoLaunch, {
						model: turnModel,
						effort: turnEffort,
						runOn: settings.turnRunOnTarget,
					}),
					sessionCyberAccessProgram: turnCyberAccessProgram,
					sessionCustomContextWindow: session.customContextWindow,
					sessionSshRemoteConfig: session.sessionSshRemoteConfig,
					// A turn another agent delegated runs in the chain that agent
					// was admitted to, so its own consults spend the same budget.
					...(item.consultChain ? { consultChain: item.consultChain } : {}),
					...(item.refusalChain ? { refusalChain: item.refusalChain } : {}),
					// A conductor's message to a hosted agent: its consults reach this host and its peers.
					...(item.hostedTurn ? { hostedTurn: true } : {}),
					codexTransport: session.codexTransport,
				});
				// A spawn refused before it starts (an SSH remote that does not
				// resolve) has no process, so no exit will ever settle this tab: it
				// stayed Thinking until Stop. Throw it into the recovery below, which
				// writes the refusal as an error entry and holds the message.
				if (!managedQueue && spawnResult?.success === false) {
					throw new Error(spawnResult.error ?? 'Agent spawn was refused');
				}
				if (managedQueue) {
					if (!spawnResult.success)
						throw new Error(spawnResult.error ?? 'DispatchNativeStartFailed');
					if (!spawnResult.pianolaRunId) throw new Error('DispatchCaptureUnknown');
					consumePendingProviderHandoff(sessionId, targetTab.id, managedProviderHandoff);
					updateSessionWith(sessionId, (s) => {
						const current = s.executionQueue?.find((row) => row.id === item.id);
						if (!current || current.pendingAdmissionId !== item.pendingAdmissionId) return s;
						if (item.crossAgentMention)
							return {
								...applyQueuedItemDispatch(s, current, false),
								executionQueue: s.executionQueue,
							};
						return spawnResult.pianolaQueueReconciled
							? { ...s, executionQueue: s.executionQueue.filter((row) => row.id !== item.id) }
							: applyQueuedItemDispatch(s, current, false);
					});
				}
			} else if (item.type === 'command' && item.command) {
				// Process a slash command - find matching command
				// Check user-defined commands first, then agent-discovered commands with prompts
				const matchingAgentCommand =
					provider === 'grok'
						? undefined
						: getAgentCommands(getSession(sessionId), targetTab, provider)?.find(
								(cmd) => cmd.command === item.command && cmd.prompt
							);
				const matchingCommand =
					deps.customAICommands.find((cmd) => cmd.command === item.command) ||
					deps.speckitCommands.find((cmd) => cmd.command === item.command) ||
					deps.openspecCommands.find((cmd) => cmd.command === item.command) ||
					deps.bmadCommands?.find((cmd) => cmd.command === item.command) ||
					(matchingAgentCommand
						? {
								command: matchingAgentCommand.command,
								description: matchingAgentCommand.description,
								prompt: matchingAgentCommand.prompt!,
							}
						: undefined);

				if (grokNativeCommand) {
					// The exact `/name args` text, with no system prompt, New Session Message
					// or template pass: main refuses any other prompt for the intent, and the
					// new process must advertise the same entry before it is submitted.
					const nativeText = slashInput!;
					if (await refuseChangedCommand()) return false;
					// The native command must reach Grok exactly as typed, so it has no place for a
					// Federation sender's agent-only text: refuse it rather than run without it.
					if (item.agentContext || item.agentNotes) {
						await settleUnsentCommand(
							`${item.command} is a Grok command that runs exactly as typed, so it cannot carry a consult's replies or the @mention notes. Send it without an @mention, or as a message.`
						);
						return false;
					}
					const expectedGrokSpawnSelection = await getQueuedCommandSpawnSelection(sessionId, item);
					if (deps.isCancelled?.()) {
						await settleUnsentCommand();
						return false;
					}
					// No asynchronous gap between this selection check and the spawn.
					const selectionRefusal = getQueuedCommandSelectionRefusal(sessionId, item);
					if (selectionRefusal) {
						await settleUnsentCommand(selectionRefusal);
						return false;
					}
					useSessionStore.getState().addLogToTab(
						sessionId,
						{
							source: 'user',
							text: nativeText,
							aiCommand: { command: item.command, description: 'Grok native command' },
							queuedItemId: item.id,
							...(item.typed && { typed: item.typed }),
							...sentFromFields(item.originHost),
							...(item.forceParallel && { forceParallel: true }),
						},
						targetTab.id
					);
					const result = await window.maestro.process.spawn({
						sessionId: targetSessionId,
						queueItemId: item.id,
						toolType: session.toolType,
						cwd: session.cwd,
						command: commandToUse,
						args: spawnArgs,
						prompt: nativeText,
						grokNativeCommand,
						expectedGrokSpawnSelection,
						agentSessionId: tabAgentSessionId ?? undefined,
						readOnlyMode: isReadOnly,
						permissionMode: effectivePermissionMode,
						sessionCustomPath: session.customPath,
						sessionCustomArgs: session.customArgs,
						sessionAdditionalDirectories: session.additionalDirectories,
						sessionCustomEnvVars: session.customEnvVars,
						sessionCustomModel: turnModel,
						sessionCustomEffort: turnEffort,
						sessionCustomContextWindow: session.customContextWindow,
						sessionSshRemoteConfig: session.sessionSshRemoteConfig,
						codexTransport: session.codexTransport,
					});
					if (result?.success === false) {
						throw new Error(
							'error' in result && typeof result.error === 'string'
								? result.error
								: 'Native Grok command spawn was refused'
						);
					}
				} else if (matchingCommand) {
					if (scopedCommand && (await refuseChangedCommand())) return false;
					if (deps.isCancelled?.()) {
						await settleUnsentCommand();
						return false;
					}
					const remote = session.sessionSshRemoteConfig?.enabled === true;
					const sshRemoteId = remote
						? getSessionSshRemoteId({ sessionSshRemoteConfig: session.sessionSshRemoteConfig })
						: undefined;
					if (remote && !sshRemoteId) throw new Error('Queued command SSH target is unresolved');
					let gitBranch: string | undefined;
					if (session.isGitRepo) {
						try {
							// AI turns launch in session.cwd; remoteCwd tracks the terminal's cd.
							const status = await gitService.getStatus(session.cwd, sshRemoteId);
							gitBranch = status.branch;
						} catch {
							// Ignore git errors
						}
					}

					// Substitute $ARGUMENTS with command arguments, or append args if no placeholder
					const promptWithArgs = expandCommandArguments(matchingCommand.prompt, item.commandArgs);

					// Substitute {{TEMPLATE_VARIABLES}}
					const substitutedPrompt = substituteTemplateVariables(promptWithArgs, {
						session,
						gitBranch,
						groupId: session.groupId,
						activeTabId: targetTab.id,
						conductorProfile: deps.conductorProfile,
					});

					// A command's prompt is only known here, so a command on the Auto
					// model is routed at its dispatch, on the prompt it expands to.
					const [appendSystemPromptForCommand, autoLaunch] = await Promise.all([
						prepareMaestroSystemPrompt({
							session,
							activeTabId: targetTab.id,
							consultChain: item.consultChain,
						}),
						settleAuto(substitutedPrompt),
					]);

					// Preparation yields to settings/tab changes and Stop. Validate before
					// recording a command that may never be admitted.
					if (scopedCommand && (await refuseChangedCommand())) return false;
					const expectedGrokSpawnSelection = scopedCommand
						? await getQueuedCommandSpawnSelection(sessionId, item)
						: undefined;
					if (deps.isCancelled?.()) {
						await settleUnsentCommand();
						return false;
					}

					// No asynchronous gap between this selection check and the spawn.
					const selectionRefusal =
						scopedCommand && getQueuedCommandSelectionRefusal(sessionId, item);
					if (selectionRefusal) {
						await settleUnsentCommand(selectionRefusal);
						return false;
					}

					// Add user log showing the command with its interpolated prompt
					useSessionStore.getState().addLogToTab(
						sessionId,
						{
							source: 'user',
							text: substitutedPrompt,
							images: hasImages ? item.images : undefined,
							aiCommand: {
								command: matchingCommand.command,
								description: matchingCommand.description,
							},
							// Same stamp `markTabRunningQueuedItem` puts on a message card:
							// this entry is written before the spawn, so a spawn that throws
							// has to be able to take it back out again.
							queuedItemId: item.id,
							...(item.typed && { typed: item.typed }),
							...sentFromFields(item.originHost),
							...(item.forceParallel && { forceParallel: true }),
						},
						targetTab.id
					);

					// Track this command for automatic synopsis on completion
					synopsisBeforeCommand = getSession(sessionId)?.pendingAICommandForSynopsis;
					commandSynopsisWritten = true;
					updateSession(sessionId, (s) => ({
						...s,
						pendingAICommandForSynopsis: matchingCommand.command,
					}));

					// Claim any pending inline provider handoff so configured Maestro prompt
					// commands carry prior thread context just like normal messages. Native
					// Grok commands stay outside this branch so they reach Grok verbatim.
					const baseCommandPrompt = prependNewSessionMessageOnFirstTurn(
						withTurnAgentText(
							// Without secrets, like a detached message above.
							item.detachedSession ? redactForModel(substitutedPrompt).text : substitutedPrompt,
							{ agentContext: item.agentContext }
						),
						session.newSessionMessage,
						tabAgentSessionId
					);
					// Context waiting for the tab's own model stays for the tab's own model.
					const commandHandoff = item.detachedSession
						? { prompt: baseCommandPrompt, claimed: undefined }
						: takePendingProviderHandoff(
								sessionId,
								targetTab.id,
								session.toolType,
								baseCommandPrompt
							);
					claimedProviderHandoff = commandHandoff.claimed;
					const effectiveCommandPrompt = appendAgentNotes(
						commandHandoff.prompt,
						turnAgentNotes(item)
					);

					// Spawn agent with the prompt through the existing admission boundary.
					const result = await window.maestro.process.spawn({
						sessionId: targetSessionId,
						queueItemId: item.id,
						querySource: item.querySource,
						toolType: session.toolType,
						cwd: session.cwd,
						command: commandToUse,
						args: spawnArgs,
						// Agent-only, like the message branch: the log entry above keeps
						// the bare command prompt. A Federation sender's agent-only text
						// lays around it as a headless host lays it (`assembleTurn()`).
						prompt: effectiveCommandPrompt,
						images: hasImages ? item.images : undefined,
						appendSystemPrompt: appendSystemPromptForCommand,
						// Main checks enqueue-time configuration before its own preparation.
						...(scopedCommand && { expectedGrokSpawnSelection }),
						agentSessionId: tabAgentSessionId ?? undefined,
						readOnlyMode: isReadOnly,
						permissionMode: effectivePermissionMode,
						sessionCustomPath: session.customPath,
						sessionCustomArgs: session.customArgs,
						sessionAdditionalDirectories: session.additionalDirectories,
						sessionCustomEnvVars: session.customEnvVars,
						...turnSpawnSettings(autoLaunch, {
							model: turnModel,
							effort: turnEffort,
							runOn: settings.turnRunOnTarget,
						}),
						sessionCyberAccessProgram: turnCyberAccessProgram,
						sessionCustomContextWindow: session.customContextWindow,
						sessionSshRemoteConfig: session.sessionSshRemoteConfig,
						...(item.consultChain ? { consultChain: item.consultChain } : {}),
						...(item.refusalChain ? { refusalChain: item.refusalChain } : {}),
						codexTransport: session.codexTransport,
					});
					if (result?.success === false) {
						throw new Error(
							'error' in result && typeof result.error === 'string'
								? result.error
								: 'Queued command spawn was refused'
						);
					}
				} else {
					// Unknown command - add error log and reset to idle
					useSessionStore.getState().addLogToTab(
						sessionId,
						{
							source: 'error',
							text: `Unknown command: ${item.command}`,
						},
						item.tabId
					);
					// Nothing spawned and nothing will: the command does not exist, so
					// no exit is coming to settle this turn. Release the tab it was
					// marked on and keep the agent busy if another tab is mid-turn.
					updateSessionWith(sessionId, (s) => applyQueuedItemRelease(s, targetTab.id));
					return false;
				}
			}
			clearSpawnCollision(item.id);
			return true;
		} catch (error: any) {
			logger.error('[processQueuedItem] Failed to process queued item:', undefined, error);
			if (managedQueue) {
				const id = `queue-admission:${item.id}`;
				const tab = getSession(sessionId)?.aiTabs.find((t) => t.id === item.tabId);
				if (tab && !tab.logs.some((log) => log.id === id))
					useSessionStore.getState().addLogToTab(
						sessionId,
						{
							id,
							source: 'error',
							text: `Managed queue held: ${error.message ?? String(error)}. Check admission status before retrying.`,
						},
						item.tabId
					);
				throw error; // host journal owns uncertainty; never recreate/resume this row
			}

			restorePendingProviderHandoff(sessionId, targetTab.id, claimedProviderHandoff);
			restorePendingMergedContext(sessionId, targetTab.id, claimedMergedContext, error);

			// This is the ONE owner of dispatch-failure recovery. It used to only do
			// the bookkeeping half (idle the tab, write an error frame) and leave the
			// prompt itself to whichever caller happened to be driving, on the theory
			// that "every caller wraps this in a .catch() that puts the prompt back".
			// Five of the eight did not: the process-exit drain and the batch drain
			// rejected into nothing at all, and Stop / force-kill only logged. A spawn
			// collision there destroyed the message outright - out of the queue, into
			// a transcript card, never sent. Recovery therefore lives HERE, where the
			// failure is known, and every call site is free to just log.
			//
			// "Agent process already running" is a collision, not an outcome the user
			// can act on: the tab is mid-turn and this dispatch simply arrived too
			// early (Stop dispatches the next item before the interrupted child has
			// exited, and the exit listener then dispatches it again). It self-corrects
			// on the next drain trigger, so the item goes back runnable and no red
			// frame is written - during an outage that frame lands directly under the
			// retry card already explaining the wait. Any other failure would repeat
			// identically on the next tick, so the item comes back HELD: preserved,
			// visible, one click from Force Send, and unable to spin the queue.
			//
			// "Self-corrects" assumes the old process actually goes away. When its
			// entry never clears, the runnable item re-triggers the drain that just
			// failed, so collisions are counted: the drain backs off between them
			// (see noteSpawnCollision), and past the cap the item is held with an
			// error frame like any other failure rather than spinning forever.
			// The web-desktop bridge refused the dispatch locally while it reconnects:
			// the host never received it. Held quietly until the reconnect reconcile
			// releases it (no red frame), never paused. The ownership probe below
			// would be refused the same way, so it is not asked.
			const notSent = isBridgeNotSentError(error);
			// A refused command can arrive beside a live read-only/forced turn.
			// Recovery must hold this item without releasing that process's tab.
			const liveCommandOwner =
				!notSent &&
				scopedCommand &&
				(await probeSessionAiProcesses(sessionId, targetTab.id)).targetTabActive;
			const isSpawnCollision = isAgentAlreadyRunningError(error);
			const isTransientCollision =
				isSpawnCollision && noteSpawnCollision(item.id) < SPAWN_COLLISION_MAX_ATTEMPTS;
			if (!isTransientCollision) clearSpawnCollision(item.id);
			// An item with no tabId was dispatched to the active tab. Recover THAT
			// tab: releasing an undefined tab left it Thinking with nothing running.
			const recoveryItem = item.tabId ? item : { ...item, tabId: targetTab.id };
			holdFailedDispatch(sessionId, recoveryItem, error, {
				collision: isTransientCollision || liveCommandOwner,
				transient: isTransientCollision,
				notSent,
				amend: (recovered) =>
					commandSynopsisWritten && recovered.pendingAICommandForSynopsis === item.command
						? { ...recovered, pendingAICommandForSynopsis: synopsisBeforeCommand }
						: recovered,
			});

			// Ask the bridge to reconcile now: that pass releases the hold.
			if (notSent) requestWebBridgeReconcile();

			// Rethrow. Recovery is not the same as handling: `retryStore.fireRetry`
			// documents that it expects a dispatch-time throw so it can reschedule
			// rather than strand an outage entry in-flight, and callers that want to
			// know a send failed (Force Send's toast, the batch loop) read it here.
			throw error;
		} finally {
			if (plainQueueKey) pendingPlainQueueDispatches.delete(plainQueueKey);
		}
	},

	killAgent: async (sessionId, suffix?) => {
		const target = suffix ? `${sessionId}-${suffix}` : `${sessionId}-ai`;
		try {
			await window.maestro.process.kill(target);
		} catch {
			// Process may not exist
		}
	},

	interruptAgent: async (sessionId) => {
		try {
			await window.maestro.process.interrupt(sessionId);
		} catch {
			// Process may not exist
		}
	},
}));
