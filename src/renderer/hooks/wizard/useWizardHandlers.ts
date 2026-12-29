/**
 * useWizardHandlers - extracted from App.tsx
 *
 * Orchestrates all wizard-related handlers:
 *   - Inline wizard lifecycle (start, complete, thinking toggle)
 *   - Wizard state syncing (context → tab state)
 *   - Wizard message routing with thinking content extraction
 *   - Slash command discovery for active sessions
 *   - /history command (synopsis generation + history entry)
 *   - /skills command (lists Claude Code skills)
 *   - /wizard command (starts inline wizard)
 *   - Wizard tab launching from Auto Run panel
 *   - Onboarding wizard → session creation
 *
 * Reads from: sessionStore, settingsStore, modalStore, groupChatStore
 * Contexts: useInlineWizardContext, useWizard, useInputContext
 */

import { agentCommandScope, getAgentCommands } from '../../utils/agentCommands';
import { projectTabProvider, resolveTabProvider } from '../../utils/providerTabSessions';
import {
	isBridgeTransportReady,
	isExpectedBridgeError,
	WEB_BRIDGE_STATE_EVENT,
} from '../../../shared/bridgeError';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useShallow } from 'zustand/react/shallow';
import { shallow } from 'zustand/shallow';
import type { GrokCommandDiscoveryResult } from '../../../main/agents/grok-skills';
import {
	getGrokCommandScope,
	hasCurrentGrokCommandBinding,
	readGrokCommandDiscovery,
} from '../../slashCommands';
import { useEventListener } from '../utils/useEventListener';
import { useStableCallback } from '../utils/useStableCallback';
import {
	controlMirroredWizard,
	setWizardThinking,
	toggleWizardThinking,
} from '../../services/wizardControl';
import { isMirroredWizard, ownWizardState, projectWizardState } from '../../utils/wizardMirror';
import { isWebDesktop } from '../../utils/runtimeContext';
import type { WizardRemoteAction, WizardRemoteResult } from '../../../shared/wizardRemote';
import { resolveModelEffort } from '../agent/useAgentModelEffortOptions';
import type { ToolType, LogEntry, Session, AITab, BatchRunConfig } from '../../types';
import {
	useSessionStore,
	selectActiveSession,
	getActiveSession,
	getSessionById,
	mapSessionTab,
	updateSessionWith,
	updateAiTab,
} from '../../stores/sessionStore';
import { useSettingsStore } from '../../stores/settingsStore';
import { applyDefaultAgentTokenProxy } from '../../services/agentGateway';
import { useUIStore } from '../../stores/uiStore';
import { useModalStore } from '../../stores/modalStore';
import { notifyToast } from '../../stores/notificationStore';
import { notifyHistoryEntryAdded } from '../../services/historyEntryToast';
import { getActiveTab, createTab, flattenWizardIntoTab } from '../../utils/tabHelpers';
import {
	requestWizardTabAutoName,
	requestWizardTabAutoNameForMessage,
	WIZARD_TAB_PLACEHOLDER_NAME,
} from '../../services/tabAutoNaming';
import {
	hostedTargetOf,
	renameHostedTab,
	settleHostedWizardTab,
	startHostedConversation,
} from '../../services/hostedTurns';
import { renameTabThroughDesktop } from '../../services/desktopTabEdit';
import { generateId } from '../../utils/ids';
import { getSlashCommandDescription } from '../../constants/app';
import { validateNewSession } from '../../utils/sessionValidation';
import {
	getSessionSshRemoteId,
	isSessionRemote,
	recordAgentCreated,
} from '../../utils/sessionHelpers';
import { buildNewAgentRecord, newAgentClaudeInteractive } from '../../../shared/newAgentRecord';
import { resolveAgentAccountKey } from '../../../shared/providerProfiles';
import { parseSynopsis } from '../../../shared/synopsis';
import { supportsNativeControl } from '../../../shared/maestro-lib/providers/native-control';

let cachedAutorunSynopsisPrompt: string | null = null;
let wizardHandlersPromptsLoaded = false;

export async function loadWizardHandlersPrompts(force = false): Promise<void> {
	if (wizardHandlersPromptsLoaded && !force) return;

	const result = await window.maestro.prompts.get('autorun-synopsis');
	if (!result.success) {
		throw new Error(`Failed to load autorun-synopsis prompt: ${result.error}`);
	}
	cachedAutorunSynopsisPrompt = result.content!;
	wizardHandlersPromptsLoaded = true;
}

function getAutorunSynopsisPrompt(): string {
	if (!wizardHandlersPromptsLoaded || cachedAutorunSynopsisPrompt === null) {
		return '';
	}
	return cachedAutorunSynopsisPrompt;
}

import type { BuiltinCommandTarget } from '../../services/maestroBuiltinCommands';

/**
 * The agent and tab a built-in slash command runs for: the named tab, or the active one when the
 * composer typed it. A named tab that is gone resolves to no tab, never to the active one. The
 * agent is projected onto that tab's provider, so the command reads the provider the tab runs on.
 */
function resolveBuiltinCommandTarget(target: BuiltinCommandTarget | undefined): {
	session: Session | undefined;
	tab: AITab | undefined;
} {
	const saved = target ? getSessionById(target.sessionId) : (getActiveSession() ?? undefined);
	if (!saved) return { session: undefined, tab: undefined };
	const tab = target
		? saved.aiTabs.find((candidate) => candidate.id === target.tabId)
		: (getActiveTab(saved) ?? undefined);
	if (!tab) return { session: projectTabProvider(saved, undefined).agent, tab: undefined };
	// The tab as its provider sees it too: its session id is that provider's slot.
	const projected = projectTabProvider(saved, tab);
	return { session: projected.agent, tab: projected.tab ?? tab };
}
import {
	formatClaudeSkillsMessage,
	HISTORY_COMMAND_TEXT,
	historySynopsisElapsedMs,
	historySynopsisPrompt,
	skillsCommandErrorText,
} from '../../../shared/maestroBuiltinCommandText';
import { gitService } from '../../services/git';
import { isAdaptiveModeDefaultOn } from '../../../shared/agentConstants';
import { normalizeAdditionalDirectories } from '../../../shared/additionalDirectories';
import { normalizePeerAgents, peerGrantAccessMap } from '../../../shared/peerAgents';
import { getHomeDir } from '../../utils/homeDir';
import { DEFAULT_BATCH_PROMPT } from '../../components/BatchRunnerModal';
import type { PreviousUIState, UseInlineWizardReturn } from '../batch/useInlineWizard';
import type { WizardState } from '../../components/Wizard/WizardContext';
import type { HistoryEntryInput } from '../agent/useAgentSessionManagement';
import type { AgentSpawnResult } from '../agent/useAgentExecution';
import { logger } from '../../utils/logger';
import { getClaudeTokenSourceFields } from '../../../shared/claudeTokenMode';
import { canonicalJson } from '../../../shared/canonicalJson';

// ============================================================================
// Dependencies interface
// ============================================================================

export interface UseWizardHandlersDeps {
	/** Re-read main-owned provider defaults when completion opens or closes. */
	slashCommandOpen?: boolean;
	/** Inline wizard context - the full return value from useInlineWizard */
	inlineWizardContext: UseInlineWizardReturn;
	/** Onboarding wizard context - state, completeWizard, clearResumeState, openWizard, resetWizard, restoreState */
	wizardContext: {
		state: WizardState;
		completeWizard: (sessionId: string | null) => Promise<void>;
		clearResumeState: () => Promise<void>;
		openWizard: () => void;
		resetWizard: () => void;
		restoreState: (state: Partial<WizardState>) => void;
	};
	/** Spawn a background synopsis for /history command */
	spawnBackgroundSynopsis: (
		sessionId: string,
		cwd: string,
		resumeAgentSessionId: string,
		prompt: string,
		toolType?: ToolType,
		sessionConfig?: {
			customPath?: string;
			customArgs?: string;
			customEnvVars?: Record<string, string>;
			customModel?: string;
			customContextWindow?: number;
			sessionSshRemoteConfig?: {
				enabled: boolean;
				remoteId: string | null;
				workingDirOverride?: string;
			};
		}
	) => Promise<AgentSpawnResult>;
	/** Add a history entry */
	addHistoryEntry: (entry: HistoryEntryInput) => void;
	/** Start a batch run */
	startBatchRun: (sessionId: string, config: BatchRunConfig, folderPath: string) => void;
	/** Ref to handleAutoRunRefresh (set after useAutoRunHandlers) */
	handleAutoRunRefreshRef: React.MutableRefObject<(() => void) | null>;
	/** Ref to setInputValue (set after useInputHandlers) */
	setInputValueRef: React.MutableRefObject<((value: string) => void) | null>;
	/** Ref to main input element (for focusing after wizard launch) */
	inputRef: React.RefObject<HTMLTextAreaElement | null>;
}

// ============================================================================
// Type helpers (local-only types not available from imports)
// ============================================================================

// (All major types are now imported from their source modules above)

// ============================================================================
// Return type
// ============================================================================

export interface UseWizardHandlersReturn {
	/** Ephemeral metadata for the selected Grok tab, never expandable prompt bodies. */
	grokCommandDiscovery: GrokCommandDiscoveryResult | null;
	/**
	 * Wrapper for sendInlineWizardMessage that routes thinking chunks to tab state. Sends to the
	 * active tab's wizard, or to `target` (a web client's message to a wizard that runs here).
	 */
	sendWizardMessageWithThinking: (
		content: string,
		images?: string[],
		target?: BuiltinCommandTarget
	) => Promise<void>;
	/**
	 * Handler for /history command - spawns synopsis and saves to history. Runs for the active tab,
	 * or for `target` (a send from a Federation client or the CLI, `runMaestroBuiltinCommand()`).
	 */
	handleHistoryCommand: (target?: BuiltinCommandTarget) => Promise<void>;
	/** Handler for /skills command - lists Claude Code skills, for the active tab or `target` */
	handleSkillsCommand: (target?: BuiltinCommandTarget) => Promise<void>;
	/** Handler for /wizard command - starts inline wizard */
	handleWizardCommand: (args: string) => void;
	/** Launch wizard in a new tab from Auto Run panel */
	handleLaunchWizardTab: () => void;
	/** Whether wizard is active on the current tab */
	isWizardActiveForCurrentTab: boolean;
	/** Leaves wizard mode without completing, preserving the wizard conversation in the tab */
	handleExitWizard: (tabId?: string) => void;
	/** Converts wizard tab to normal session with context */
	handleWizardComplete: () => void;
	/** Converts wizard tab to normal session AND opens the Batch Runner for the generated docs */
	handleWizardCompleteAndStartAutoRun: () => void;
	/** Generates documents for active tab */
	handleWizardLetsGo: () => void;
	/** Toggles thinking display on wizard tab */
	handleToggleWizardShowThinking: () => void;
	/** Stops the wizard's running turn on the tab, keeping the wizard open */
	handleStopWizardTurn: (tabId?: string) => void;
	/** Sends the active tab's last failed wizard message again */
	handleWizardRetry: () => void;
	/** Dismisses the active tab's wizard error */
	handleWizardClearError: () => void;
	/** Creates a new session from onboarding wizard with Auto Run configured */
	handleWizardLaunchSession: (wantsTour: boolean) => Promise<void>;
	/** Resume wizard from saved state, handling invalid agent/directory redirects */
	handleWizardResume: (options?: { directoryInvalid?: boolean; agentInvalid?: boolean }) => void;
	/** Clear saved state and open a fresh wizard */
	handleWizardStartFresh: () => Promise<void>;
	/** Close the resume modal without action */
	handleWizardResumeClose: () => void;
}

// ============================================================================
// Hook implementation
// ============================================================================

/**
 * Whether the agent's discovered command list is refreshed every time it is
 * selected and replaced whole: Codex (its skills change with its account),
 * Antigravity (no turn reports its skills, so a skill added or removed would
 * otherwise never show; the probe is cached in main), and Claude on an SSH
 * remote (the list comes from the remote, cached in main, and must never keep
 * commands found on this machine).
 */
/** Whether discovery runs with the agent's own vars, as its turns do. */
function discoversWithAgentEnv(toolType: Session['toolType']): boolean {
	return toolType === 'codex' || toolType === 'claude-code' || toolType === 'antigravity';
}

function refreshesStoredCommands(session: Session): boolean {
	return (
		session.toolType === 'codex' ||
		session.toolType === 'antigravity' ||
		(session.toolType === 'claude-code' && isSessionRemote(session))
	);
}

export function useWizardHandlers(deps: UseWizardHandlersDeps): UseWizardHandlersReturn {
	const {
		inlineWizardContext,
		wizardContext,
		spawnBackgroundSynopsis,
		addHistoryEntry,
		startBatchRun,
		handleAutoRunRefreshRef,
		setInputValueRef,
		inputRef,
		slashCommandOpen,
	} = deps;

	// PERF: Never useSessionStore(selectActiveSession). Streamed logs/tokens would
	// wake App via this hook. Effects use narrow fields; callbacks resolve via getState().
	const activeSessionId = useSessionStore((s) => selectActiveSession(s)?.id);
	const activeTabId = useSessionStore((s) => selectActiveSession(s)?.activeTabId);
	const activeToolType = useSessionStore((s) => {
		const session = selectActiveSession(s);
		return session ? resolveTabProvider(getActiveTab(session), session) : undefined;
	});
	const activeCommandScope = useSessionStore((s) => {
		const session = selectActiveSession(s);
		return session ? agentCommandScope(session, getActiveTab(session)) : undefined;
	});
	const activeCwd = useSessionStore((s) => selectActiveSession(s)?.cwd);
	const activeCustomPath = useSessionStore((s) => selectActiveSession(s)?.customPath);
	// Codex, and Claude on an SSH remote, refresh their persisted command lists on
	// focus; their own write must not retrigger discovery. The list read is the one
	// kept for the active tab's provider.
	const activeAgentCommands = useSessionStore((s) => {
		const session = selectActiveSession(s);
		if (!session) return undefined;
		const tab = getActiveTab(session);
		return refreshesStoredCommands(projectTabProvider(session, tab).agent)
			? undefined
			: getAgentCommands(session, tab);
	});
	// The agent's own vars pick its account (CODEX_HOME, CLAUDE_CONFIG_DIR, or
	// agy's config), so discovery runs with them, on this machine or on the remote.
	const activeDiscoveryEnv = useSessionStore((s) => {
		const session = selectActiveSession(s);
		return session && activeToolType && discoversWithAgentEnv(activeToolType)
			? projectTabProvider(session, getActiveTab(session)).agent.customEnvVars
			: undefined;
	});
	// The global shell vars go to a local probe too (main builds its env with them),
	// so they can pick the account as well (a Claude account's custom commands too).
	const discoveryShellEnv = useSettingsStore((s) => s.shellEnvVars);
	const activeSshRemoteId = useSessionStore((s) => {
		const session = selectActiveSession(s);
		return isSessionRemote(session) ? getSessionSshRemoteId(session) : undefined;
	});
	// Turning SSH on before a remote is picked leaves the remote id unset, so it
	// is watched on its own: the agent must drop a list found on this machine.
	const activeSshEnabled = useSessionStore((s) => isSessionRemote(selectActiveSession(s)));
	const activeProjectRoot = useSessionStore((s) => selectActiveSession(s)?.projectRoot);

	// --- Store actions (stable) ---
	const { setSessions, setActiveSessionId } = useMemo(() => useSessionStore.getState(), []);
	const { setActiveRightTab, setActiveFocus } = useUIStore.getState();

	// --- Inline wizard context ---
	const {
		startWizard: startInlineWizard,
		endWizard: endInlineWizard,
		generateDocuments: generateInlineWizardDocuments,
		sendMessage: sendInlineWizardMessage,
		getStateForTab: getInlineWizardStateForTab,
		isWizardActiveForTab: isInlineWizardActiveForTab,
		selectWizardTab: selectInlineWizardTab,
		wizardActiveTabs: inlineWizardActiveTabs,
		cancelTurn: cancelInlineWizardTurn,
		retryLastMessage: retryInlineWizardMessage,
		clearError: clearInlineWizardError,
		setCrewCompatible: setInlineWizardCrewCompatible,
	} = inlineWizardContext;

	// --- Onboarding wizard context ---
	const { state: wizardState, completeWizard, clearResumeState } = wizardContext;

	// Grok receipts belong to one selected conversation and configuration, not the
	// persisted agentCommands list. Shallow selectors avoid waking App for log deltas.
	const grokScope = useSessionStore(useShallow((s) => getGrokCommandScope(selectActiveSession(s))));
	const grokShellEnv = useSettingsStore((s) => (grokScope ? s.shellEnvVars : undefined));
	const grokConfigOpen = useModalStore((s) =>
		grokScope ? s.isOpen('settings') || s.isOpen('editAgent') : false
	);
	const [grokRefresh, setGrokRefresh] = useState(0);
	const refreshGrokDiscovery = useCallback(() => setGrokRefresh((revision) => revision + 1), []);
	const isGrokSelected = !!grokScope;
	useEventListener('focus', refreshGrokDiscovery, { enabled: isGrokSelected });
	useEffect(() => {
		if (!isGrokSelected) return;
		return window.maestro.settings.onExternalChange(refreshGrokDiscovery);
	}, [isGrokSelected, refreshGrokDiscovery]);
	const grokSelection = useMemo(
		() => ({ grokScope, grokShellEnv, grokConfigOpen, grokRefresh, slashCommandOpen }),
		[grokScope, grokShellEnv, grokConfigOpen, grokRefresh, slashCommandOpen]
	);
	const [grokDiscovery, setGrokDiscovery] = useState<{
		selection: typeof grokSelection;
		result: GrokCommandDiscoveryResult;
	} | null>(null);
	useEffect(() => {
		setGrokDiscovery(null);
		if (!grokSelection.grokScope || grokSelection.grokConfigOpen) return;
		const currentSession = getActiveSession();
		if (!currentSession) return;
		const selectedTab = currentSession.aiTabs.find((tab) => tab.id === currentSession.activeTabId);
		const controller = new AbortController();
		let expiry: ReturnType<typeof setTimeout> | undefined;
		const unavailable: GrokCommandDiscoveryResult = {
			status: 'unavailable',
			commands: [],
			reason: 'observation-unavailable',
		};
		const stillSelected = () =>
			!controller.signal.aborted &&
			shallow(grokSelection.grokScope, getGrokCommandScope(getActiveSession())) &&
			grokSelection.grokShellEnv === useSettingsStore.getState().shellEnvVars &&
			!useModalStore.getState().isOpen('settings') &&
			!useModalStore.getState().isOpen('editAgent');
		void readGrokCommandDiscovery(currentSession, selectedTab, controller.signal)
			.then((discovered) => {
				if (!stillSelected()) return;
				let result = discovered ?? unavailable;
				if (result.status === 'discovered') {
					if (!hasCurrentGrokCommandBinding(result, selectedTab?.agentSessionId))
						result = unavailable;
				}
				setGrokDiscovery({ selection: grokSelection, result });
				if (result.status === 'discovered' && result.binding) {
					// Expire once; do not poll a process that might no longer exist.
					expiry = setTimeout(
						() => {
							if (stillSelected())
								setGrokDiscovery({ selection: grokSelection, result: unavailable });
						},
						Math.max(0, result.binding.observedAt + 30_000 - Date.now())
					);
				}
			})
			.catch(() => {
				if (!stillSelected()) return;
				logger.error('[GrokSlashCommands] Selected command discovery failed');
				setGrokDiscovery({ selection: grokSelection, result: unavailable });
			});
		return () => {
			controller.abort();
			clearTimeout(expiry);
		};
	}, [grokSelection]);
	// Hide old metadata on the very render that changes scope, before effect cleanup.
	const grokCommandDiscovery =
		grokScope && grokDiscovery?.selection === grokSelection ? grokDiscovery.result : null;

	// ========================================================================
	// Slash command discovery effect
	// ========================================================================
	// The provider-level vars (set per provider, not per agent) that discovery
	// runs with when the agent has none of its own: main uses
	// `effectiveAgentCustomEnvVars(agentEnv, providerEnv)`, the agent's set or else
	// the provider's. They can point the CLI at another account, so they are part
	// of where a list was found. Read again on every selection; discovery waits for
	// the read made for the current one (`read` matches `providerEnvReadRef`).
	const providerEnvReadRef = useRef(0);
	const [providerEnv, setProviderEnv] = useState<{
		read: number;
		env: Record<string, string>;
	} | null>(null);
	const providerEnvTool =
		activeToolType && discoversWithAgentEnv(activeToolType) && activeDiscoveryEnv === undefined
			? activeToolType
			: undefined;
	useEffect(() => {
		if (!providerEnvTool) return;
		const read = ++providerEnvReadRef.current;
		let cancelled = false;
		const agents = window.maestro?.agents;
		const pending =
			typeof agents?.getCustomEnvVars === 'function'
				? agents.getCustomEnvVars(providerEnvTool)
				: Promise.resolve(null);
		pending
			.then((env) => {
				if (!cancelled) setProviderEnv({ read, env: env ?? {} });
			})
			.catch((error) => {
				if (cancelled) return;
				if (!isExpectedBridgeError(error)) {
					logger.warn(
						'[SlashCommandDiscovery] Could not read provider env vars:',
						undefined,
						error
					);
				}
				// Keyed as before, without them: discovery still runs.
				setProviderEnv({ read, env: {} });
			});
		return () => {
			cancelled = true;
		};
	}, [activeSessionId, providerEnvTool]);

	// Keep reconnects on the current effect's cancellable discovery operation.
	const discoverCommandsRef = useRef<(() => void) | null>(null);
	useEventListener(WEB_BRIDGE_STATE_EVENT, () => discoverCommandsRef.current?.());
	// Where each agent's stored command list was found: the machine ('local', or
	// the SSH remote's id), the folder (project skills and commands live in it),
	// and the agent's own vars (its account). In memory only: a list restored from
	// disk is taken as found where the agent is now, so an edit to the account or
	// a move to another machine or folder finds the list again.
	const commandsFoundOnRef = useRef(new Map<string, string>());
	// Track local Claude agent-probe completion separately from custom-command loads:
	// custom commands arriving from .claude/commands before the deferred probe fires
	// must not mark the agent probe complete or cancel its pending discovery.
	const customCommandsFetchedOnRef = useRef(new Map<string, string>());
	const agentProbeCompletedOnRef = useRef(new Map<string, string>());
	useEffect(() => {
		const savedSession = getActiveSession();
		if (!savedSession) return;
		const tab = getActiveTab(savedSession);
		const { agent: currentSession } = projectTabProvider(savedSession, tab);
		const scope = agentCommandScope(savedSession, tab);
		if (
			currentSession.toolType !== 'claude-code' &&
			currentSession.toolType !== 'opencode' &&
			currentSession.toolType !== 'copilot-cli' &&
			currentSession.toolType !== 'codex' &&
			currentSession.toolType !== 'antigravity'
		)
			return;
		// A list that is refreshed on focus is replaced whole. For a remote Claude
		// agent that also drops commands an older build collected on this machine.
		const replacesStored = refreshesStoredCommands(currentSession);
		const isLocalClaude =
			currentSession.toolType === 'claude-code' && !isSessionRemote(currentSession);
		const sessionId = currentSession.id;
		// SSH is on but no remote is picked: there is nowhere to ask, and this
		// machine is the wrong place. Keep no list that was found anywhere else.
		// Needs neither the origin nor the provider vars, so it does not wait.
		if (replacesStored && isSessionRemote(currentSession) && activeSshRemoteId === undefined) {
			commandsFoundOnRef.current.delete(sessionId);
			if (currentSession.agentCommands?.length) {
				updateSessionWith(sessionId, (s) => ({ ...s, agentCommands: [] }));
			}
			return;
		}
		const usesProviderEnv =
			discoversWithAgentEnv(currentSession.toolType) && currentSession.customEnvVars === undefined;
		// Wait for this selection's read of the provider vars, or the list's origin
		// would be taken under the wrong vars.
		if (usesProviderEnv && providerEnv?.read !== providerEnvReadRef.current) return;
		const foundOn = `${activeSshRemoteId ?? 'local'}\0${currentSession.cwd}\0${canonicalJson(
			(discoversWithAgentEnv(currentSession.toolType)
				? (currentSession.customEnvVars ?? providerEnv?.env)
				: undefined) ?? {}
		)}${
			// A probe on this machine gets the global shell vars, and so does an
			// Antigravity probe on a remote, as its turns there do. Claude and Codex
			// probes on a remote run with the remote's own env.
			(activeSshRemoteId === undefined || currentSession.toolType === 'antigravity') &&
			discoveryShellEnv
				? `\0${canonicalJson(discoveryShellEnv)}`
				: ''
		}`;
		const storedFoundOn = commandsFoundOnRef.current.get(sessionId);
		if (replacesStored) {
			// A list found on another machine or account goes now, even if asking
			// here comes back empty-handed: its prompts point at that machine's files.
			if (
				storedFoundOn !== undefined &&
				storedFoundOn !== foundOn &&
				getAgentCommands(savedSession, tab)?.length
			) {
				commandsFoundOnRef.current.set(sessionId, foundOn);
				updateSessionWith(sessionId, (s) => ({ ...s, agentCommands: [] }));
			}
			// A list restored from disk is taken as found where the agent is now (as
			// below), so a failed first probe still leaves an origin to compare with.
			// Local only: on a remote, the failure path clears a restored list instead.
			if (
				storedFoundOn === undefined &&
				activeSshRemoteId === undefined &&
				getAgentCommands(savedSession, tab)?.length
			) {
				commandsFoundOnRef.current.set(sessionId, foundOn);
			}
		}
		// The list is kept per tab provider scope, so a probe or a custom-command
		// load counts only for the scope it ran in: switching a tab to another
		// provider (or account) and back must probe again, not skip as done.
		const probedOn = `${foundOn}\0${scope}`;
		const agentProbeDone = agentProbeCompletedOnRef.current.get(sessionId) === probedOn;
		if (!replacesStored && getAgentCommands(savedSession, tab)?.length) {
			if (storedFoundOn === undefined) {
				commandsFoundOnRef.current.set(sessionId, foundOn);
				if (!isLocalClaude || currentSession.agentCommandsProbed !== false) {
					agentProbeCompletedOnRef.current.set(sessionId, probedOn);
					return;
				}
			} else if (storedFoundOn === foundOn) {
				if (!isLocalClaude || agentProbeDone) return;
			} else {
				// The agent moved off the machine or the account its list was found on: drop the list.
				// Clearing it runs this effect again, which finds the commands here.
				commandsFoundOnRef.current.set(sessionId, foundOn);
				customCommandsFetchedOnRef.current.delete(sessionId);
				agentProbeCompletedOnRef.current.delete(sessionId);
				updateSessionWith(sessionId, (s) => ({
					...s,
					agentCommands: [],
					agentCommandsProbed: false,
				}));
				return;
			}
		}

		const projectRoot = currentSession.projectRoot;
		const customCommandsKey = `${probedOn}\0${projectRoot}`;
		let cancelled = false;

		const mergeCommands = (
			existing: { command: string; description: string; prompt?: string }[],
			newCmds: { command: string; description: string; prompt?: string }[]
		) => {
			const merged = [...existing];
			for (const cmd of newCmds) {
				if (!merged.some((c) => c.command === cmd.command)) {
					merged.push(cmd);
				}
			}
			return merged;
		};

		const fetchCustomCommands = async () => {
			try {
				const account = resolveAgentAccountKey(
					currentSession.toolType,
					{ ...discoveryShellEnv, ...currentSession.customEnvVars },
					getHomeDir()
				);
				const customClaudeCommands = await window.maestro.claude.getCommands(
					projectRoot,
					account ?? undefined
				);
				if (cancelled) return;

				const customCommandObjects = (customClaudeCommands || []).map(
					(cmd: { command: string; description: string }) => ({
						command: cmd.command,
						description: cmd.description,
					})
				);

				if (customCommandObjects.length > 0) {
					commandsFoundOnRef.current.set(sessionId, foundOn);
					customCommandsFetchedOnRef.current.set(sessionId, customCommandsKey);
					updateSessionWith(sessionId, (s) => {
						const liveTab = s.aiTabs.find((candidate) => candidate.id === tab?.id);
						if (!liveTab || agentCommandScope(s, liveTab) !== scope) return s;
						const existingCommands = getAgentCommands(s, liveTab) || [];
						return {
							...s,
							agentCommandsScope: scope,
							agentCommands: mergeCommands(existingCommands, customCommandObjects),
							// Keep probe-completed false unless the full CLI probe has already
							// run so quitting before the 15s deferred probe never skips built-in
							// slash commands on the next launch.
							// A flag set for another scope's list says nothing about this one.
							agentCommandsProbed:
								s.agentCommandsScope === scope ? (s.agentCommandsProbed ?? false) : false,
						};
					});
				} else {
					customCommandsFetchedOnRef.current.set(sessionId, customCommandsKey);
				}
			} catch (error) {
				if (!cancelled && !isExpectedBridgeError(error)) {
					logger.error(
						'[SlashCommandDiscovery] Failed to fetch custom commands:',
						undefined,
						error
					);
				}
			}
		};

		const discoverAgentCommands = async () => {
			try {
				const agentSlashCommands = await window.maestro.agents.discoverSlashCommands(
					currentSession.toolType,
					currentSession.cwd,
					currentSession.customPath,
					activeSshRemoteId,
					...(currentSession.customEnvVars !== undefined ? [currentSession.customEnvVars] : [])
				);
				if (cancelled) return;

				const agentCommandObjects = (agentSlashCommands ?? []).map((cmd) => ({
					command: cmd.name.startsWith('/') ? cmd.name : `/${cmd.name}`,
					description:
						cmd.description ?? getSlashCommandDescription(cmd.name, currentSession.toolType),
					prompt: cmd.prompt,
				}));

				if (
					agentCommandObjects.length > 0 ||
					(replacesStored && (agentSlashCommands !== null || activeSshRemoteId !== undefined))
				) {
					commandsFoundOnRef.current.set(sessionId, foundOn);
					agentProbeCompletedOnRef.current.set(sessionId, probedOn);
					updateSessionWith(sessionId, (s) => {
						const liveTab = s.aiTabs.find((candidate) => candidate.id === tab?.id);
						if (!liveTab || agentCommandScope(s, liveTab) !== scope) return s;
						const existingCommands = getAgentCommands(s, liveTab) || [];
						return {
							...s,
							agentCommandsScope: scope,
							agentCommands: replacesStored
								? agentCommandObjects
								: mergeCommands(existingCommands, agentCommandObjects),
							agentCommandsProbed: true,
						};
					});
				} else if (agentSlashCommands !== null) {
					agentProbeCompletedOnRef.current.set(sessionId, probedOn);
					updateSessionWith(sessionId, (s) =>
						s.agentCommandsProbed === true || s.agentCommandsScope !== scope
							? s
							: { ...s, agentCommandsProbed: true }
					);
				}
			} catch (error) {
				// A remote agent never keeps a list that was not found on its remote,
				// even when the remote could not be asked this time.
				if (
					!cancelled &&
					activeSshRemoteId !== undefined &&
					commandsFoundOnRef.current.get(sessionId) !== foundOn
				) {
					commandsFoundOnRef.current.set(sessionId, foundOn);
					updateSessionWith(sessionId, (s) =>
						s.agentCommands?.length ? { ...s, agentCommands: [] } : s
					);
				}
				if (!cancelled && !isExpectedBridgeError(error)) {
					logger.error(
						'[SlashCommandDiscovery] Failed to discover agent commands:',
						undefined,
						error
					);
				}
			}
		};

		let deferredProbeTimer: ReturnType<typeof setTimeout> | null = null;
		const discover = () => {
			if (!isBridgeTransportReady()) return;
			// `claude:getCommands` reads this machine's command folders. For an agent
			// on an SSH remote (SSH or hosted) the probe below runs on the remote and
			// names its commands, so this machine's are never mixed in.
			if (isLocalClaude) {
				if (customCommandsFetchedOnRef.current.get(sessionId) !== customCommandsKey) {
					void fetchCustomCommands();
				}
				if (agentProbeCompletedOnRef.current.get(sessionId) === probedOn) {
					return;
				}
				// Local Claude slash command probing spawns a full `claude --print`
				// process (~600 MB on Windows). Run immediately when the slash-command
				// popup is open; otherwise defer until idle so startup and rapid agent
				// switching never spawn heavy background CLIs unnecessarily.
				if (slashCommandOpen) {
					void discoverAgentCommands();
				} else if (!deferredProbeTimer) {
					deferredProbeTimer = setTimeout(() => {
						deferredProbeTimer = null;
						if (!cancelled) void discoverAgentCommands();
					}, 15_000);
				}
				return;
			}
			void discoverAgentCommands();
		};
		discoverCommandsRef.current = discover;
		discover();

		return () => {
			cancelled = true;
			if (deferredProbeTimer) clearTimeout(deferredProbeTimer);
			discoverCommandsRef.current = null;
		};
	}, [
		activeSessionId,
		activeTabId,
		activeCommandScope,
		activeToolType,
		activeCwd,
		activeCustomPath,
		activeAgentCommands,
		activeDiscoveryEnv,
		discoveryShellEnv,
		providerEnv,
		activeSshRemoteId,
		activeSshEnabled,
		activeProjectRoot,
		slashCommandOpen,
	]);

	// ========================================================================
	// Restart reconciliation: retire wizards that did not survive the app
	// ========================================================================
	// `tab.wizardState` persists to disk, the in-memory wizard in useInlineWizard
	// does not. So every wizard tab on a freshly loaded app is stale by definition.
	// Sweep them all once, flattening each transcript into its tab, rather than
	// waiting for the user to click each tab (which used to blank it on arrival).
	const restartSweepDoneRef = useRef(false);
	const sessionsLoaded = useSessionStore((s) => s.sessionsLoaded);
	useEffect(() => {
		if (!sessionsLoaded || restartSweepDoneRef.current) return;
		restartSweepDoneRef.current = true;

		const summaryFor = (tabId: string): LogEntry => ({
			id: `wizard-ended-${tabId}`,
			timestamp: Date.now(),
			source: 'system',
			text: 'Wizard mode did not survive the app restart. The conversation above is preserved and you can keep chatting in this tab.',
		});

		setSessions((prev) => {
			let changed = false;
			const next = prev.map((s) => {
				// A wizard mirrored from the desktop is alive there, whatever this client restarted.
				if (!s.aiTabs.some(ownWizardState)) return s;
				changed = true;
				return {
					...s,
					aiTabs: s.aiTabs.map((tab) =>
						ownWizardState(tab)
							? flattenWizardIntoTab(tab, {
									summary: (tab.wizardState?.conversationHistory ?? []).length
										? summaryFor(tab.id)
										: undefined,
								})
							: tab
					),
				};
			});
			return changed ? next : prev;
		});
	}, [sessionsLoaded, setSessions]);

	// ========================================================================
	// Wizard state sync effect (context → tab state)
	// ========================================================================
	useEffect(() => {
		const activeSession = getActiveSession();
		if (!activeSession) return;

		const activeTab = getActiveTab(activeSession);
		const tabId = activeTab?.id;
		if (!tabId) return;

		const tabWizardState = getInlineWizardStateForTab(tabId);
		const hasWizardOnThisTab = tabWizardState?.isActive || tabWizardState?.isGeneratingDocs;
		const currentTabWizardState = ownWizardState(activeTab);

		if (!hasWizardOnThisTab && !currentTabWizardState) {
			return;
		}

		// No live wizard behind a tab that still carries wizard state - the safety
		// net for any exit that dropped the in-memory wizard without flattening.
		// Flatten rather than clear: clearing here used to delete the whole wizard
		// conversation, which lives ONLY in `wizardState.conversationHistory` and
		// never in `tab.logs`, leaving the user an empty tab.
		if (!hasWizardOnThisTab && currentTabWizardState) {
			const hadConversation = (currentTabWizardState.conversationHistory ?? []).length > 0;
			const summary: LogEntry | undefined = hadConversation
				? {
						id: `wizard-ended-${tabId}`,
						timestamp: Date.now(),
						source: 'system',
						text: 'Wizard mode ended. The conversation above is preserved and you can keep chatting in this tab.',
					}
				: undefined;
			updateAiTab(activeSession.id, tabId, (tab) => flattenWizardIntoTab(tab, { summary }));
			settleHostedWizardTab(activeSession.id, tabId);
			return;
		}

		if (!tabWizardState) {
			return;
		}

		updateAiTab(activeSession.id, tabId, (tab) => {
			const wizardState = projectWizardState(tabWizardState, tab.wizardState);
			return wizardState === tab.wizardState ? tab : { ...tab, wizardState };
		});
	}, [activeSessionId, activeTabId, getInlineWizardStateForTab]);

	// Wizards on tabs that are not in front keep their drawn state current too: a web client can be
	// looking at one while the desktop shows another tab, and it only ever sees what is drawn here.
	useEffect(() => {
		const activeSession = getActiveSession();
		const activeTab = activeSession ? getActiveTab(activeSession) : null;
		for (const [tabId, { sessionId }] of inlineWizardActiveTabs) {
			const state = getInlineWizardStateForTab(tabId);
			if (!sessionId || !state || tabId === activeTab?.id) continue;
			updateAiTab(sessionId, tabId, (tab) => {
				const wizardState = projectWizardState(state, tab.wizardState);
				return wizardState === tab.wizardState ? tab : { ...tab, wizardState };
			});
		}
	}, [activeSessionId, activeTabId, getInlineWizardStateForTab, inlineWizardActiveTabs]);

	// ========================================================================
	// sendWizardMessageWithThinking
	// ========================================================================
	const sendWizardMessageWithThinking = useCallback(
		async (content: string, images?: string[], target?: BuiltinCommandTarget) => {
			const { session: currentSession, tab: activeTab } = resolveBuiltinCommandTarget(target);
			if (!currentSession) return;

			if (activeTab && isMirroredWizard(activeTab)) {
				const sent = await controlMirroredWizard(currentSession.id, activeTab.id, {
					action: 'send',
					content,
					images,
				});
				// The composer was cleared at send. A refused message goes back into it, unless the
				// user moved on to another tab.
				if (!sent && resolveBuiltinCommandTarget(undefined).tab?.id === activeTab.id) {
					setInputValueRef.current?.(content);
					if (images?.length) {
						updateAiTab(currentSession.id, activeTab.id, (tab) =>
							tab.stagedImages.length ? tab : { ...tab, stagedImages: images }
						);
					}
				}
				return;
			}

			if (activeTab?.wizardState) {
				updateAiTab(currentSession.id, activeTab.id, (tab) => {
					if (!tab.wizardState) return tab;
					return {
						...tab,
						wizardState: {
							...tab.wizardState,
							thinkingContent: '',
							toolExecutions: [],
						},
					};
				});
			}

			const sessionId = currentSession.id;
			const tabId = activeTab?.id;

			// Pass the active tab id explicitly so the message lands on the wizard the user is
			// looking at - useInlineWizard's currentTabId fallback can point at a stale tab when
			// multiple wizards (e.g. council seats) are open concurrently.
			await sendInlineWizardMessage(
				content,
				images,
				{
					onThinkingChunk: (chunk) => {
						if (!sessionId || !tabId) return;

						const trimmed = chunk.trim();
						if (
							trimmed.startsWith('{"') &&
							(trimmed.includes('"confidence"') || trimmed.includes('"message"'))
						) {
							return;
						}

						updateAiTab(sessionId, tabId, (t) => {
							if (!t.wizardState?.showWizardThinking) return t;
							return {
								...t,
								wizardState: {
									...t.wizardState,
									thinkingContent: (t.wizardState.thinkingContent || '') + chunk,
								},
							};
						});
					},
					onToolExecution: (toolEvent) => {
						if (!sessionId || !tabId) return;

						updateAiTab(sessionId, tabId, (t) => {
							if (!t.wizardState?.showWizardThinking) return t;
							return {
								...t,
								wizardState: {
									...t.wizardState,
									toolExecutions: [...(t.wizardState.toolExecutions || []), toolEvent],
								},
							};
						});
					},
				},
				tabId
			);
		},
		[activeSessionId, sendInlineWizardMessage, setInputValueRef]
	);

	// ========================================================================
	// handleHistoryCommand - /history slash command
	// ========================================================================
	const handleHistoryCommand = useCallback(
		async (target?: BuiltinCommandTarget) => {
			const { session: currentSession, tab: activeTab } = resolveBuiltinCommandTarget(target);
			if (!currentSession) {
				logger.warn('[handleHistoryCommand] No active session');
				return;
			}

			// A named tab that is gone has nowhere to write; never fall back to the active tab.
			if (!activeTab) {
				logger.warn('[handleHistoryCommand] No target tab');
				return;
			}
			const agentSessionId = activeTab.agentSessionId;
			const addLogToTab = useSessionStore.getState().addLogToTab;

			if (!agentSessionId) {
				const errorLog: LogEntry = {
					id: generateId(),
					timestamp: Date.now(),
					source: 'system',
					text: HISTORY_COMMAND_TEXT.noSession,
				};
				addLogToTab(currentSession.id, errorLog, activeTab.id);
				return;
			}

			const pendingLog: LogEntry = {
				id: generateId(),
				timestamp: Date.now(),
				source: 'system',
				text: HISTORY_COMMAND_TEXT.pending,
			};
			addLogToTab(currentSession.id, pendingLog, activeTab.id);

			try {
				const synopsisPrompt = historySynopsisPrompt(
					getAutorunSynopsisPrompt(),
					activeTab.lastSynopsisTime
				);
				const synopsisTime = Date.now();

				const result = await spawnBackgroundSynopsis(
					currentSession.id,
					currentSession.cwd,
					agentSessionId,
					synopsisPrompt,
					currentSession.toolType,
					{
						customPath: currentSession.customPath,
						customArgs: currentSession.customArgs,
						customEnvVars: currentSession.customEnvVars,
						customModel: currentSession.customModel,
						customContextWindow: currentSession.customContextWindow,
						sessionSshRemoteConfig: currentSession.sessionSshRemoteConfig,
					}
				);

				if (result.success && result.response) {
					const parsed = parseSynopsis(result.response);

					if (parsed.nothingToReport) {
						updateAiTab(currentSession.id, activeTab.id, (tab) => ({
							...tab,
							logs: tab.logs.map((log) =>
								log.id === pendingLog.id
									? { ...log, text: HISTORY_COMMAND_TEXT.nothingToReport }
									: log
							),
						}));
						return;
					}

					const elapsedTimeMs = historySynopsisElapsedMs(activeTab, synopsisTime);

					addHistoryEntry({
						type: 'AUTO',
						summary: parsed.shortSummary,
						fullResponse: parsed.fullSynopsis,
						agentSessionId,
						sessionId: currentSession.id,
						projectPath: currentSession.cwd,
						sessionName: activeTab.name || undefined,
						usageStats: result.usageStats,
						contextUsage: result.contextUsage,
						elapsedTimeMs,
					});

					updateAiTab(currentSession.id, activeTab.id, (tab) => ({
						...tab,
						lastSynopsisTime: synopsisTime,
						logs: tab.logs.map((log) =>
							log.id === pendingLog.id
								? { ...log, text: HISTORY_COMMAND_TEXT.saved(parsed.shortSummary) }
								: log
						),
					}));

					notifyHistoryEntryAdded(currentSession, activeTab, parsed.shortSummary);
				} else {
					updateAiTab(currentSession.id, activeTab.id, (tab) => ({
						...tab,
						logs: tab.logs.map((log) =>
							log.id === pendingLog.id ? { ...log, text: HISTORY_COMMAND_TEXT.failed } : log
						),
					}));
				}
			} catch (error) {
				logger.error('[handleHistoryCommand] Error:', undefined, error);
				updateAiTab(currentSession.id, activeTab.id, (tab) => ({
					...tab,
					logs: tab.logs.map((log) =>
						log.id === pendingLog.id
							? { ...log, text: HISTORY_COMMAND_TEXT.error((error as Error).message) }
							: log
					),
				}));
			}
		},
		[activeSessionId, spawnBackgroundSynopsis, addHistoryEntry]
	);

	// ========================================================================
	// handleSkillsCommand - /skills slash command
	// ========================================================================
	const handleSkillsCommand = useCallback(
		async (target?: BuiltinCommandTarget) => {
			const { session: currentSession, tab: activeTab } = resolveBuiltinCommandTarget(target);
			if (!currentSession) {
				logger.warn('[handleSkillsCommand] No active session');
				return;
			}

			if (currentSession.toolType !== 'claude-code') {
				logger.warn('[handleSkillsCommand] Skills command only available for Claude Code');
				return;
			}

			if (!activeTab) {
				logger.warn('[handleSkillsCommand] No active tab');
				return;
			}

			const addLogToTab = useSessionStore.getState().addLogToTab;

			try {
				const userLog: LogEntry = {
					id: generateId(),
					timestamp: Date.now(),
					source: 'user',
					text: '/skills',
				};
				addLogToTab(currentSession.id, userLog, activeTab.id);

				const skills = await (window as any).maestro.claude.getSkills(currentSession.projectRoot);

				const skillsMessage = formatClaudeSkillsMessage(skills);

				const skillsLog: LogEntry = {
					id: generateId(),
					timestamp: Date.now(),
					source: 'system',
					text: skillsMessage,
				};
				addLogToTab(currentSession.id, skillsLog, activeTab.id);
			} catch (error) {
				logger.error('[handleSkillsCommand] Error:', undefined, error);
				const errorLog: LogEntry = {
					id: generateId(),
					timestamp: Date.now(),
					source: 'system',
					text: skillsCommandErrorText((error as Error).message),
				};
				addLogToTab(currentSession.id, errorLog, activeTab.id);
			}
		},
		[activeSessionId]
	);

	// ========================================================================
	// handleWizardCommand - /wizard slash command
	// ========================================================================
	const handleWizardCommand = useCallback(
		(args: string) => {
			const savedSession = getActiveSession();
			const currentSession = savedSession
				? projectTabProvider(savedSession, getActiveTab(savedSession)).agent
				: undefined;
			if (!currentSession) {
				logger.warn('[handleWizardCommand] No active session');
				return;
			}

			const activeTab = getActiveTab(currentSession);
			if (!activeTab) {
				logger.warn('[handleWizardCommand] No active tab');
				return;
			}

			const currentUIState: PreviousUIState = {
				readOnlyMode: activeTab.readOnlyMode ?? false,
				saveToHistory: activeTab.saveToHistory ?? true,
				showThinking: activeTab.showThinking ?? 'off',
			};

			const currentConductorProfile = useSettingsStore.getState().conductorProfile;
			// Capture this tab's overrides; the shared launch path resolves provider defaults.
			const { model, effort } = resolveModelEffort(activeTab, currentSession, {
				defaultModel: '',
				defaultEffort: '',
			});

			startInlineWizard(
				args || undefined,
				currentUIState,
				currentSession.projectRoot || currentSession.cwd,
				currentSession.toolType,
				currentSession.name,
				activeTab.id,
				currentSession.id,
				currentSession.autoRunFolderPath,
				currentSession.sessionSshRemoteConfig,
				currentConductorProfile,
				{
					customPath: currentSession.customPath,
					customArgs: currentSession.customArgs,
					customEnvVars: currentSession.customEnvVars,
					customModel: model || undefined,
					customEffort: effort || undefined,
					claudeTokenSource: getClaudeTokenSourceFields(currentSession),
				}
			);

			const withPlaceholderName = (tab: AITab): AITab =>
				tab.id === activeTab.id ? { ...tab, name: WIZARD_TAB_PLACEHOLDER_NAME } : tab;

			updateAiTab(currentSession.id, activeTab.id, (tab) => ({
				...tab,
				name: WIZARD_TAB_PLACEHOLDER_NAME,
			}));
			// A hosted tab's name lives on its host; the host's name comes back with it.
			renameHostedTab(currentSession, activeTab.id, WIZARD_TAB_PLACEHOLDER_NAME);

			// `/wizard <input>` already says what we are working on, so the placeholder
			// can be replaced right away instead of waiting for the first chat message.
			// The snapshot carries the placeholder we just wrote: starting a wizard in an
			// already-named tab deliberately resets that name, and naming's guard reads
			// the tab it is handed - the stale name would make it decline to touch it.
			if (args) {
				requestWizardTabAutoName(
					{ ...currentSession, aiTabs: currentSession.aiTabs.map(withPlaceholderName) },
					activeTab.id,
					args
				);
			}

			const wizardLog: LogEntry = {
				id: generateId(),
				timestamp: Date.now(),
				source: 'system',
				text: args
					? `Starting wizard with: "${args}"`
					: 'Starting wizard for Auto Run documents...',
			};
			useSessionStore.getState().addLogToTab(currentSession.id, wizardLog);
		},
		[activeSessionId, startInlineWizard]
	);

	// ========================================================================
	// handleLaunchWizardTab - launches wizard in a new tab
	// ========================================================================
	const handleLaunchWizardTab = useCallback(() => {
		const currentSession = getActiveSession();
		if (!currentSession) {
			logger.warn('[handleLaunchWizardTab] No active session');
			return;
		}

		const currentDefaults = useSettingsStore.getState();
		const currentUIState: PreviousUIState = {
			readOnlyMode: false,
			saveToHistory: currentDefaults.defaultSaveToHistory,
			showThinking: currentDefaults.defaultShowThinking,
		};

		// Start the wizard in the tab just opened, read back from the store so a host tab and a
		// local tab start it the same way.
		const startWizardInTab = (tabId: string) => {
			const session = getSessionById(currentSession.id);
			const tab = session?.aiTabs.find((candidate) => candidate.id === tabId);
			if (!session || !tab) {
				logger.warn('[handleLaunchWizardTab] The new wizard tab is gone');
				return;
			}
			// The new tab inherits the agent configuration, not the previous tab's overrides.
			const { model, effort } = resolveModelEffort(tab, session, {
				defaultModel: '',
				defaultEffort: '',
			});
			startInlineWizard(
				undefined,
				currentUIState,
				session.projectRoot || session.cwd,
				session.toolType,
				session.name,
				tabId,
				session.id,
				session.autoRunFolderPath,
				session.sessionSshRemoteConfig,
				useSettingsStore.getState().conductorProfile,
				{
					customPath: session.customPath,
					customArgs: session.customArgs,
					customEnvVars: session.customEnvVars,
					customModel: model || undefined,
					customEffort: effort || undefined,
					claudeTokenSource: getClaudeTokenSourceFields(session),
				}
			);
			useSessionStore
				.getState()
				.addLogToTab(
					session.id,
					{ source: 'system', text: 'Starting wizard for Auto Run documents...' },
					tabId
				);
		};

		// A hosted agent's tabs live on its host, so the wizard's tab is a host tab, as the tab
		// `/wizard` runs in is: the conversation is kept in this window, each of its turns runs on
		// the host (`hostedUnattendedTurn.ts`), and the wizard hands its name and session to that
		// host tab when it ends (`settleHostedWizardTab()`). A host that refuses the tab says so in a toast, and no wizard starts.
		if (hostedTargetOf(currentSession)) {
			void startHostedConversation(currentSession, {
				name: WIZARD_TAB_PLACEHOLDER_NAME,
				afterTabId: currentSession.activeTabId,
				fields: {
					saveToHistory: currentDefaults.defaultSaveToHistory,
					showThinking: currentDefaults.defaultShowThinking,
				},
			}).then((tabId) => {
				if (tabId) startWizardInTab(tabId);
			});
			return;
		}

		const result = createTab(currentSession, {
			name: WIZARD_TAB_PLACEHOLDER_NAME,
			saveToHistory: currentDefaults.defaultSaveToHistory,
			showThinking: currentDefaults.defaultShowThinking,
		});
		if (!result) {
			logger.warn('[handleLaunchWizardTab] Failed to create new tab');
			return;
		}

		const newTab = result.tab;
		const updatedSession = result.session;

		updateSessionWith(currentSession.id, () => ({
			...updatedSession,
			activeTabId: newTab.id,
		}));

		setTimeout(() => startWizardInTab(newTab.id), 0);
	}, [activeSessionId, startInlineWizard]);

	// ========================================================================
	// isWizardActiveForCurrentTab - derived value
	// ========================================================================
	const activeTabMirrorsWizard = useSessionStore((s) => {
		const session = selectActiveSession(s);
		return isMirroredWizard(session ? getActiveTab(session) : undefined);
	});
	const isWizardActiveForCurrentTab = useMemo(() => {
		if (activeTabMirrorsWizard) return true;
		const activeSession = getActiveSession();
		if (!activeSession) return false;
		const activeTab = getActiveTab(activeSession);
		if (!activeTab) return false;
		// Use the per-tab primitive instead of the hook's singleton currentTabId - the latter only
		// tracks the last-touched wizard and is wrong when concurrent wizards run on multiple tabs.
		// Reactivity comes from isInlineWizardActiveForTab (useCallback on tabStates), not from
		// a full-session subscription.
		return isInlineWizardActiveForTab(activeTab.id);
	}, [activeSessionId, activeTabId, activeTabMirrorsWizard, isInlineWizardActiveForTab]);

	// Keep useInlineWizard's internal currentTabId pointed at whatever tab the user is currently on,
	// so that sendMessage/setMode/setGoal/etc. (which fall back to currentTabId) route to the right
	// wizard when multiple are active concurrently.
	useEffect(() => {
		const activeSession = getActiveSession();
		if (!activeSession) return;
		const activeTab = getActiveTab(activeSession);
		if (!activeTab) return;
		if (isInlineWizardActiveForTab(activeTab.id)) {
			selectInlineWizardTab(activeTab.id);
		}
	}, [activeSessionId, activeTabId, isInlineWizardActiveForTab, selectInlineWizardTab]);

	// ========================================================================
	// completeWizardImpl - shared logic for wizard completion
	// Converts the wizard tab to a normal session. When `startAutoRun` is true,
	// also points the session's Auto Run folder at the freshly generated
	// subfolder and opens the Batch Runner modal so the user can kick off the
	// generated playbook in one click.
	// ========================================================================
	const completeWizardImpl = useCallback(
		(opts: { startAutoRun: boolean; target?: BuiltinCommandTarget }) => {
			const { session: currentSession, tab: activeTabLocal } = resolveBuiltinCommandTarget(
				opts.target
			);
			const wizState = activeTabLocal?.wizardState;
			if (!currentSession || !activeTabLocal || !wizState) return;

			const generatedDocs = wizState.generatedDocuments || [];
			// When starting Auto Run, point the session at the generated subfolder
			// so the Batch Runner modal lists the freshly created docs.
			const withAutoRunPointer = (s: Session): Session =>
				opts.startAutoRun && wizState.subfolderPath
					? {
							...s,
							autoRunFolderPath: wizState.subfolderPath,
							autoRunSelectedFile: generatedDocs[0]?.filename.replace(/\.md$/i, ''),
							autoRunContentVersion: (s.autoRunContentVersion || 0) + 1,
						}
					: s;
			// Pre-seed the Batch Runner with EVERY generated doc (filenames
			// without `.md`) so the user doesn't have to add them by hand.
			// Defer one tick so the session update commits before the modal
			// reads activeSession.autoRunFolderPath.
			const openBatchRunner = () => {
				const presetDocuments = generatedDocs.map((d) => d.filename.replace(/\.md$/i, ''));
				setTimeout(() => {
					useModalStore.getState().openModal('batchRunner', { presetDocuments });
				}, 0);
			};

			if (isMirroredWizard(activeTabLocal)) {
				// The desktop turns the tab into a normal one. The Batch Runner opens here, on the
				// screen of the person who asked for it.
				void controlMirroredWizard(currentSession.id, activeTabLocal.id, {
					action: 'complete',
					startAutoRun: opts.startAutoRun,
				}).then((completed) => {
					if (!completed) return;
					updateSessionWith(currentSession.id, withAutoRunPointer);
					if (getActiveSession()?.id !== currentSession.id) return;
					handleAutoRunRefreshRef.current?.();
					setInputValueRef.current?.('');
					if (opts.startAutoRun) openBatchRunner();
				});
				return;
			}

			const totalTasks = generatedDocs.reduce((sum, doc) => sum + doc.taskCount, 0);
			const docNames = generatedDocs.map((d) => d.filename).join(', ');

			const summaryMessage: LogEntry = {
				id: `wizard-summary-${Date.now()}`,
				timestamp: Date.now(),
				source: 'ai',
				text:
					`## Wizard Complete\n\n` +
					`Created ${generatedDocs.length} document${
						generatedDocs.length !== 1 ? 's' : ''
					} with ${totalTasks} task${totalTasks !== 1 ? 's' : ''}:\n` +
					`${docNames}\n\n` +
					`**Next steps:**\n` +
					`1. Open the **Auto Run** tab in the right panel to view your playbook\n` +
					`2. Review and edit tasks as needed\n` +
					`3. Click **Run** to start executing tasks automatically\n\n` +
					`You can continue chatting to iterate on your playbook - the AI has full context of what was created.`,
				delivered: true,
			};

			const subfolderName = wizState.subfolderName || '';
			// The finished tab is named after the playbook folder it produced. With no
			// folder, keep whatever the tab is already called (an auto-generated
			// `wizard: ...` name, or a name the user typed) rather than resetting it to
			// the placeholder the wizard opened on.
			const tabName = subfolderName || activeTabLocal.name || WIZARD_TAB_PLACEHOLDER_NAME;
			const activeTabId = activeTabLocal.id;

			// Before the update below, so a refusal restores the name the tab had.
			if (isWebDesktop() && subfolderName) {
				void renameTabThroughDesktop(currentSession.id, activeTabId, subfolderName, {
					automatic: true,
				});
			}

			updateSessionWith(currentSession.id, (s) => ({
				...withAutoRunPointer(s),
				aiTabs: mapSessionTab(s.aiTabs, activeTabId, (tab) => ({
					...flattenWizardIntoTab(tab, { summary: summaryMessage }),
					name: tabName,
				})),
			}));

			settleHostedWizardTab(currentSession.id, activeTabId);

			// Pass the tab explicitly. The hook's internal currentTabId only tracks the
			// last-touched wizard, and completion clears `tab.wizardState` here regardless -
			// so ending the wrong tab strands a registered wizard on a tab that no longer
			// shows one, which the Left Bar then renders a wand for forever.
			endInlineWizard(activeTabId);
			if (getActiveSession()?.id === currentSession.id) handleAutoRunRefreshRef.current?.();
			// A web client's request leaves the person at the desktop alone: their draft stays, and
			// the Batch Runner opens on the client that asked.
			if (opts.target) return;
			setInputValueRef.current?.('');
			if (opts.startAutoRun) openBatchRunner();
		},
		[activeSessionId, endInlineWizard, handleAutoRunRefreshRef, setInputValueRef]
	);

	// ========================================================================
	// handleExitWizard - leave wizard mode WITHOUT completing it
	// ========================================================================
	// Backs the "Exit Wizard" button and the cancel control on the document
	// generation view. Both used to call endInlineWizard() straight through,
	// which drops `tab.wizardState` and with it the entire wizard conversation
	// plus the provider session handle. Flatten first, exactly like completion
	// does, so the tab keeps its transcript and can carry on chatting.
	const exitWizard = useCallback(
		(target: BuiltinCommandTarget) => {
			const { session: currentSession, tab: wizardTab } = resolveBuiltinCommandTarget(target);
			if (!currentSession) return;
			const { tabId } = target;

			const hasConversation = (wizardTab?.wizardState?.conversationHistory ?? []).length > 0;
			const summary: LogEntry | undefined = hasConversation
				? {
						id: `wizard-ended-${tabId}-${Date.now()}`,
						timestamp: Date.now(),
						source: 'system',
						text: 'Wizard mode ended. The conversation above is preserved and you can keep chatting in this tab.',
					}
				: undefined;

			updateAiTab(currentSession.id, tabId, (tab) => flattenWizardIntoTab(tab, { summary }));
			settleHostedWizardTab(currentSession.id, tabId);

			endInlineWizard(tabId);
		},
		[endInlineWizard]
	);

	/** Run `local` on the tab's own wizard, or send `action` to the desktop that runs it. */
	const runWizardAction = useCallback(
		async (
			tabId: string | undefined,
			action: WizardRemoteAction,
			local: (target: BuiltinCommandTarget) => unknown
		): Promise<boolean> => {
			const session = getActiveSession();
			const tab = session?.aiTabs.find(
				(candidate) => candidate.id === (tabId ?? getActiveTab(session)?.id)
			);
			if (!session || !tab) return false;
			if (isMirroredWizard(tab)) return controlMirroredWizard(session.id, tab.id, action);
			await local({ sessionId: session.id, tabId: tab.id });
			return true;
		},
		[]
	);

	const handleExitWizard = useCallback(
		(explicitTabId?: string) => {
			void runWizardAction(explicitTabId, { action: 'exit' }, (target) => {
				exitWizard(target);
				setInputValueRef.current?.('');
			});
		},
		[exitWizard, runWizardAction, setInputValueRef]
	);

	const handleStopWizardTurn = useCallback(
		(explicitTabId?: string) => {
			void runWizardAction(explicitTabId, { action: 'stop' }, ({ tabId }) =>
				cancelInlineWizardTurn(tabId)
			);
		},
		[cancelInlineWizardTurn, runWizardAction]
	);

	const handleWizardRetry = useCallback(() => {
		void runWizardAction(undefined, { action: 'retry' }, ({ tabId }) =>
			retryInlineWizardMessage(undefined, tabId)
		);
	}, [retryInlineWizardMessage, runWizardAction]);

	const handleWizardClearError = useCallback(() => {
		void runWizardAction(undefined, { action: 'clear-error' }, ({ tabId }) =>
			clearInlineWizardError(tabId)
		);
	}, [clearInlineWizardError, runWizardAction]);

	const handleWizardComplete = useCallback(
		() => completeWizardImpl({ startAutoRun: false }),
		[completeWizardImpl]
	);

	const handleWizardCompleteAndStartAutoRun = useCallback(
		() => completeWizardImpl({ startAutoRun: true }),
		[completeWizardImpl]
	);

	// ========================================================================
	// handleWizardLetsGo - generates documents for active tab
	// ========================================================================
	const handleWizardLetsGo = useCallback(() => {
		void runWizardAction(undefined, { action: 'generate' }, ({ tabId }) =>
			generateInlineWizardDocuments(undefined, tabId)
		);
	}, [generateInlineWizardDocuments, runWizardAction]);

	// ========================================================================
	// handleToggleWizardShowThinking
	// ========================================================================
	const handleToggleWizardShowThinking = useCallback(() => {
		const session = getActiveSession();
		const tab = session ? getActiveTab(session) : undefined;
		if (session && tab) toggleWizardThinking(session.id, tab.id);
	}, []);

	// ========================================================================
	// Actions a web client sends to a wizard that runs in this window
	// ========================================================================
	const applyRemoteWizardAction = useStableCallback(
		(target: BuiltinCommandTarget, action: WizardRemoteAction): WizardRemoteResult => {
			const { tabId } = target;
			const state = getInlineWizardStateForTab(tabId);
			const { session, tab } = resolveBuiltinCommandTarget(target);
			if (action.action === 'exit' && !tab) {
				// The tab was closed first; only the wizard behind it is left to end.
				if (state) void endInlineWizard(tabId);
				return { success: true };
			}
			if (!session || !tab || !(state?.isActive || state?.isGeneratingDocs)) {
				return { success: false, error: 'This wizard is no longer running on the desktop.' };
			}
			// Turns and generation run on after the answer; their progress and errors are mirrored.
			const start = (work: Promise<unknown>) => {
				void work.catch((error) =>
					logger.error('[remoteWizardAction] Wizard action failed:', undefined, error)
				);
			};
			switch (action.action) {
				case 'send':
					if (state.isWaiting || state.isGeneratingDocs) {
						return { success: false, error: 'The wizard is still working. Wait or stop it first.' };
					}
					requestWizardTabAutoNameForMessage(session, tab, action.content);
					start(sendWizardMessageWithThinking(action.content, action.images, target));
					break;
				case 'generate':
					if (!state.isGeneratingDocs) start(generateInlineWizardDocuments(undefined, tabId));
					break;
				case 'retry':
					if (!state.isWaiting) start(retryInlineWizardMessage(undefined, tabId));
					break;
				case 'stop':
					start(cancelInlineWizardTurn(tabId));
					break;
				case 'clear-error':
					clearInlineWizardError(tabId);
					break;
				case 'exit':
					exitWizard(target);
					break;
				case 'complete':
					completeWizardImpl({ startAutoRun: action.startAutoRun, target });
					break;
				case 'show-thinking':
					setWizardThinking(target.sessionId, tabId, action.enabled);
					break;
				case 'crew':
					setInlineWizardCrewCompatible(action.enabled, tabId);
					break;
			}
			return { success: true };
		}
	);
	useEffect(() => {
		if (isWebDesktop()) return;
		return window.maestro.process.onRemoteControlWizard?.(
			(sessionId, tabId, action, responseChannel) => {
				let result: WizardRemoteResult = {
					success: false,
					error: 'The desktop could not run the wizard action.',
				};
				try {
					result = applyRemoteWizardAction({ sessionId, tabId }, action);
				} finally {
					window.maestro.process.sendRemoteAutoRunResponse(responseChannel, result);
				}
			}
		);
	}, [applyRemoteWizardAction]);

	// ========================================================================
	// handleWizardLaunchSession - creates session from onboarding wizard
	// ========================================================================
	const handleWizardLaunchSession = useCallback(
		async (wantsTour: boolean) => {
			const {
				selectedAgent,
				directoryPath,
				additionalDirectories,
				peerAgents,
				agentName,
				generatedDocuments,
				customPath,
				customArgs,
				customEnvVars,
				enableMaestroP,
				maestroPMode,
				maestroPPath,
				codexTransport,
				harnessControlMode,
				sessionSshRemoteConfig,
				autoRunMode,
			} = wizardState;

			if (!selectedAgent || !directoryPath) {
				logger.error('Wizard launch failed: missing agent or directory');
				throw new Error('Missing required wizard data');
			}

			const currentSessions = useSessionStore.getState().sessions;

			const newId = generateId();
			const sessionName = agentName || `${selectedAgent} Session`;

			const validation = validateNewSession(
				sessionName,
				directoryPath,
				selectedAgent as ToolType,
				currentSessions
			);
			if (!validation.valid) {
				logger.error(`Wizard session validation failed: ${validation.error}`);
				notifyToast({
					type: 'error',
					title: 'Agent Creation Failed',
					message: validation.error || 'Cannot create duplicate agent',
				});
				throw new Error(validation.error || 'Session validation failed');
			}

			const agent = await (window as any).maestro.agents.get(selectedAgent);
			if (!agent) {
				throw new Error(`Agent not found: ${selectedAgent}`);
			}

			const wizardSshRemoteId = getSessionSshRemoteId({ sessionSshRemoteConfig });
			const isGitRepo = await gitService.isRepo(directoryPath, wizardSshRemoteId);
			let gitBranches: string[] | undefined;
			let gitTags: string[] | undefined;
			let gitRefsCacheTime: number | undefined;
			if (isGitRepo) {
				[gitBranches, gitTags] = await Promise.all([
					gitService.getBranches(directoryPath, wizardSshRemoteId),
					gitService.getTags(directoryPath, wizardSshRemoteId),
				]);
				gitRefsCacheTime = Date.now();
			}

			const currentDefaults = useSettingsStore.getState();
			const firstDoc = generatedDocuments[0];
			const autoRunSelectedFile = firstDoc ? firstDoc.filename.replace(/\.md$/, '') : undefined;

			// Claude Token Source: honor the wizard's explicit pick when the user
			// touched the selector (enableMaestroP defined), otherwise fall back to
			// the per-agent default. maestroPMode/maestroPPath only matter when the
			// source isn't pure API, mirroring EditAgentModal's save logic.
			const resolvedEnableMaestroP =
				enableMaestroP ?? (isAdaptiveModeDefaultOn(selectedAgent) || undefined);

			const baseRecord = buildNewAgentRecord(
				{
					id: newId,
					name: sessionName,
					toolType: selectedAgent,
					cwd: directoryPath,
					saveToHistory: currentDefaults.defaultSaveToHistory,
					showThinking: currentDefaults.defaultShowThinking,
				},
				{ generateId }
			);
			const autoRunFolderPath = baseRecord.autoRunFolderPath;

			const newSession: Session = {
				...baseRecord,
				toolType: selectedAgent as ToolType,
				inputMode: 'ai',
				// getHomeDir() reads the module cache the app warmed at startup, so `~`
				// paths typed in the wizard expand the same way they do in the modals.
				additionalDirectories: normalizeAdditionalDirectories(additionalDirectories, getHomeDir()),
				// The same save rule as the agent forms: an empty list is stored as
				// absent, and a row with neither square lit is kept (it excludes).
				peerAgents: normalizePeerAgents(peerAgents),
				...peerGrantAccessMap(wizardState),
				isGitRepo,
				gitBranches,
				gitTags,
				gitRefsCacheTime,
				autoRunSelectedFile,
				customPath,
				customArgs,
				customEnvVars,
				sessionSshRemoteConfig,
				enableMaestroP: resolvedEnableMaestroP,
				maestroPMode: resolvedEnableMaestroP ? maestroPMode : undefined,
				maestroPPath:
					resolvedEnableMaestroP && maestroPPath?.trim() ? maestroPPath.trim() : undefined,
				// Stored for Codex as chosen; an untouched choice stays unset (the default).
				codexTransport: selectedAgent === 'codex' ? codexTransport : undefined,
				harnessControlMode:
					supportsNativeControl(selectedAgent) && harnessControlMode === 'native'
						? 'native'
						: undefined,
				claudeInteractive: newAgentClaudeInteractive(selectedAgent),
			};

			setSessions((prev) => [...prev, newSession]);
			await applyDefaultAgentTokenProxy(newId);
			setActiveSessionId(newId);
			recordAgentCreated(newSession);

			await clearResumeState();
			await completeWizard(newId);
			// Also gated on having documents: the wizard can now finish with none
			// (the directory step offers "skip the playbook"), and landing someone
			// on an Auto Run panel that reads "No Documents Found" is worse than
			// leaving the Right Bar where it was. Do NOT reach for `autoRunMode`
			// alone here - a caller that sets it to 'none' immediately before
			// launching is writing state this closure has already captured.
			if (autoRunMode !== 'none' && generatedDocuments.length > 0) {
				setActiveRightTab('autorun');
			}

			if (wantsTour) {
				setTimeout(() => {
					useModalStore.getState().openModal('tour', { fromWizard: true });
				}, 300);
			}

			setActiveFocus('main');
			setTimeout(() => inputRef.current?.focus(), 100);

			const docsWithTasks = generatedDocuments.filter((doc) => doc.taskCount > 0);
			if (autoRunMode !== 'none' && docsWithTasks.length > 0 && autoRunFolderPath) {
				const docsToRun = autoRunMode === 'all' ? docsWithTasks : [docsWithTasks[0]];
				const batchConfig: BatchRunConfig = {
					documents: docsToRun.map((doc) => ({
						id: generateId(),
						filename: doc.filename.replace(/\.md$/, ''),
						resetOnCompletion: false,
						isDuplicate: false,
					})),
					prompt: DEFAULT_BATCH_PROMPT,
					loopEnabled: false,
				};

				setTimeout(() => {
					logger.info(
						`[Wizard] Auto-starting batch run with ${docsToRun.length} document(s):`,
						undefined,
						docsToRun.map((d) => d.filename).join(', ')
					);
					startBatchRun(newId, batchConfig, autoRunFolderPath);
				}, 500);
			}
		},
		[
			wizardState,
			setSessions,
			setActiveSessionId,
			clearResumeState,
			completeWizard,
			setActiveRightTab,
			setActiveFocus,
			startBatchRun,
			inputRef,
		]
	);

	// ====================================================================
	// Wizard Resume Handlers (Tier 3D)
	// ====================================================================

	const handleWizardResume = useCallback(
		(options?: { directoryInvalid?: boolean; agentInvalid?: boolean }) => {
			const wizardResumeState = useModalStore.getState().getData('wizardResume')?.state ?? null;
			if (!wizardResumeState) return;

			// Close the resume modal (also clears resume state data)
			useModalStore.getState().closeModal('wizardResume');

			const { directoryInvalid = false, agentInvalid = false } = options || {};

			if (agentInvalid) {
				// Redirect to agent selection step with error
				const modifiedState = {
					...wizardResumeState,
					currentStep: 'agent-selection' as const,
					selectedAgent: null,
				};
				wizardContext.restoreState(modifiedState);
			} else if (directoryInvalid) {
				// Redirect to directory selection step with error
				const modifiedState = {
					...wizardResumeState,
					currentStep: 'directory-selection' as const,
					directoryError:
						'The previously selected directory no longer exists. Please choose a new location.',
					directoryPath: '',
					isGitRepo: false,
				};
				wizardContext.restoreState(modifiedState);
			} else {
				// Restore the saved wizard state as-is
				wizardContext.restoreState(wizardResumeState);
			}

			// Open the wizard at the restored step
			wizardContext.openWizard();
		},
		[wizardContext]
	);

	const handleWizardStartFresh = useCallback(async () => {
		useModalStore.getState().closeModal('wizardResume');
		// Clear any saved resume state
		await wizardContext.clearResumeState();
		// Drop the in-memory progress too: closing the wizard keeps its state, so
		// opening without a reset would show the unfinished run again (#2038).
		wizardContext.resetWizard();
		// Open a fresh wizard
		wizardContext.openWizard();
	}, [wizardContext]);

	const handleWizardResumeClose = useCallback(() => {
		useModalStore.getState().closeModal('wizardResume');
	}, []);

	return {
		grokCommandDiscovery,
		sendWizardMessageWithThinking,
		handleHistoryCommand,
		handleSkillsCommand,
		handleWizardCommand,
		handleLaunchWizardTab,
		isWizardActiveForCurrentTab,
		handleExitWizard,
		handleWizardComplete,
		handleWizardCompleteAndStartAutoRun,
		handleWizardLetsGo,
		handleToggleWizardShowThinking,
		handleStopWizardTurn,
		handleWizardRetry,
		handleWizardClearError,
		handleWizardLaunchSession,
		handleWizardResume,
		handleWizardStartFresh,
		handleWizardResumeClose,
	};
}
