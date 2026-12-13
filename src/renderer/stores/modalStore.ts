/**
 * modalStore - Zustand store for modal visibility state
 *
 * Replaces the monolithic ModalContext (90+ fields) with a registry pattern.
 * Each modal is identified by a ModalId and stores { open: boolean, data?: T }.
 *
 * Benefits:
 * - Consumers subscribe to specific modal IDs only (granular re-renders)
 * - Single Map replaces 90 boolean fields
 * - openModal('settings', { tab }) replaces setSettingsModalOpen(true); setSettingsTab(tab)
 * - Type-safe ModalId union prevents typos
 *
 * Migration: Components can incrementally migrate from useModalContext() to useModalStore().
 * Once all consumers are migrated, ModalContext can be removed.
 */

import { create } from 'zustand';
import type { Session, SettingsTab, AgentError } from '../types';
import type { GitStreamingOperation } from '../../shared/gitUtils';
import type { SerializableWizardState } from '../components/Wizard';
import type { ConductorBadge } from '../constants/conductorBadges';
import { UI_SURFACES } from '../../shared/uiSurfaces';
import { logger } from '../utils/logger';
import { safeStorageGet, safeStorageSet } from '../utils/safeLocalStorage';

// ============================================================================
// Prompt Composer full-screen preference (persisted)
// ============================================================================
// The Prompt Composer remembers whether the user last left it windowed or
// full-screen ("expanded-expanded"). The open-composer hotkey cycles between
// the two while the modal is open, so this lives in the store (shared by the
// keyboard handler and the modal) rather than as component-local state.

const PROMPT_COMPOSER_FULLSCREEN_KEY = 'maestro.promptComposer.fullscreen';

function readStoredPromptComposerFullscreen(): boolean {
	return safeStorageGet(PROMPT_COMPOSER_FULLSCREEN_KEY) === 'true';
}

function writeStoredPromptComposerFullscreen(value: boolean): void {
	safeStorageSet(PROMPT_COMPOSER_FULLSCREEN_KEY, String(value));
}

// ============================================================================
// Modal Data Types
// ============================================================================

/** Standing ovation celebration data */
export interface StandingOvationData {
	badge: ConductorBadge;
	isNewRecord: boolean;
	recordTimeMs?: number;
}

/** First run celebration data */
export interface FirstRunCelebrationData {
	elapsedTimeMs: number;
	completedTasks: number;
	totalTasks: number;
}

/** Did You Know modal data */
export interface DidYouKnowData {
	startTipId?: string;
}

/** Lightbox modal data */
export interface LightboxData {
	image: string | null;
	images: string[];
	source: 'staged' | 'history';
	isGroupChat: boolean;
	allowDelete: boolean;
}

/** Settings modal data */
export interface SettingsModalData {
	/** When omitted, SettingsModal restores the last in-session tab and falls
	 *  back to 'general' on first open. Set to a specific tab to deep-link. */
	tab?: SettingsTab;
	promptId?: string;
	/** A `data-setting-id` (see searchableSettings.ts) to scroll to and flash on
	 *  open, the same jump a Settings search result makes. Belongs to `tab`. */
	settingId?: string;
}

/** New instance modal data */
export interface NewInstanceModalData {
	duplicatingSessionId: string | null;
	/** When set, the new agent is created inside this group (ignored if duplicatingSessionId is set - duplicates inherit the source's group). */
	presetGroupId?: string | null;
	/** When set, seeds the working directory (and a default name from its basename). Ignored if duplicatingSessionId is set - duplicates inherit the source's cwd. */
	presetWorkingDir?: string | null;
	/** The SSH remote `presetWorkingDir` is on, so a folder of an SSH or hosted agent seeds an agent on that remote. Ignored when duplicating. */
	presetSshRemoteId?: string | null;
}

/** Edit agent modal data */
export interface EditAgentModalData {
	session: Session;
}

/** Quick action modal data */
export interface QuickActionModalData {
	initialMode: 'main' | 'move-to-group' | 'agents';
}

/** Confirmation modal data */
export interface ConfirmModalData {
	message: string;
	onConfirm: () => void;
	title?: string;
	destructive?: boolean;
}

/** Rename instance modal data */
export interface RenameInstanceModalData {
	sessionId: string;
	value: string;
}

/** Rename tab modal data */
export interface RenameTabModalData {
	tabId: string;
	initialName: string;
}

/** Switch Account modal data - which agent to switch. Defaults to the active agent. */
export interface AccountSwitcherModalData {
	sessionId?: string;
}

/**
 * Snooze tab modal data - what is being snoozed, how to label it, and what the
 * dialog may offer for it. Openers build this with `resolveSnoozeTarget()`
 * (utils/snoozeHelpers.ts) rather than assembling it by hand: `tabId` can name
 * a tab of any kind OR a tiled group, and only that resolver knows which.
 */
export interface SnoozeTabModalData {
	tabId: string;
	tabLabel: string;
	/**
	 * Whether the parked tab can be prompted on return. Only a conversation
	 * can, so a file, terminal, or browser tab answers false and the dialog
	 * hides the prompt field rather than collecting one that could never be
	 * sent. Required rather than optional so a new opener has to answer it.
	 */
	canRunWakePrompt: boolean;
}

/**
 * Prompt Links modal data. Every field is a prefill for the create form: the
 * hotkey and the palette open it on the active agent, an AI tab's menu on that
 * tab's agent with its unsent draft as the prompt. Absent = the form starts
 * empty on the active agent.
 */
export interface PromptLinksModalData {
	agentId?: string;
	prompt?: string;
	/** Open on the create form. Without it the window opens on the newest link. */
	compose?: boolean;
}

/**
 * Model & effort modal data. Only the tab id travels: the modal resolves the
 * agent, the option lists, and the tab > session > agent-default ladder from
 * the stores itself, so an opener can't hand it a stale snapshot.
 */
export interface ModelEffortModalData {
	tabId: string;
}

/** Terminal tab startup command modal data */
export interface TerminalStartupCommandModalData {
	sessionId: string;
	tabId: string;
	initialCommand: string;
	initialCwd: string;
	defaultCwd: string;
}

/** Rename group modal data */
export interface RenameGroupModalData {
	groupId: string;
	value: string;
	emoji: string;
	icon?: string;
	color?: string;
}

/** Agent sessions browser data */
export interface AgentSessionsModalData {
	activeAgentSessionId: string | null;
}

/** Wizard resume modal data */
export interface WizardResumeModalData {
	state: SerializableWizardState;
}

/** Agent error modal data */
export interface AgentErrorModalData {
	sessionId: string;
	/** Direct error for displaying historical errors from chat log entries */
	historicalError?: AgentError;
}

/**
 * Provider re-authentication modal data.
 *
 * Addressed by PROVIDER, not by agent: one expired token blocks every agent
 * that shares the credential store, and they are all fixed by one login. The
 * roster of blocked agents (and the error text) lives in `authOutageStore`
 * keyed by this value, so it stays correct as more agents fail while the prompt
 * is already open.
 */
export interface ReauthModalData {
	providerKey: string;
	/**
	 * Where the login runs, when it must not be the outage's first blocked
	 * agent. Set by an ACCOUNT login (Usage Dashboard quota panels): the
	 * outage is keyed by provider, but a provider can hold several accounts,
	 * and the blocked agent may be on a different one - or the account may
	 * have no agent at all.
	 */
	host?: ReauthHost;
}

/**
 * The fields of an agent the re-auth login reads to decide where it runs and
 * which account it writes to. A real `Session` satisfies it; an account with
 * no agent is described by a synthesized one (see `quotaAccountLogin.ts`).
 */
export type ReauthHost = Pick<
	Session,
	| 'id'
	| 'name'
	| 'toolType'
	| 'cwd'
	| 'projectRoot'
	| 'customEnvVars'
	| 'customPath'
	| 'sessionSshRemoteConfig'
	| 'sshRemoteId'
	| 'remoteCwd'
>;

/**
 * Provider CLI install modal data. Addressed by the agent whose turn failed:
 * the install runs in its working directory, and Retry resends its turn.
 */
export interface ProviderInstallModalData {
	sessionId: string;
	/** The tab whose turn failed, replayed by Retry. */
	tabId?: string;
	/** The classified error message, shown above the install terminal. */
	reason?: string;
}

/** Delete agent modal data */
export interface DeleteAgentModalData {
	session: Session;
}

/** Export Agent modal: the agent to export. */
export interface AgentExportModalData {
	sessionId: string;
}

/** Move to Host modal (Federation lift): the SSH agent to lift onto its remote's host. */
export interface MoveToHostModalData {
	sessionId: string;
}

/** Import Agent modal: the Left Bar group the imported agents go in. */
export interface AgentImportModalData {
	groupId?: string;
}

/** Director's Notes modal data */
export interface DirectorNotesData {
	initialTab?: 'overview' | 'history' | 'ai-overview';
}

/** Quit confirmation modal data */
export interface QuitConfirmModalData {
	activeTerminalTasks?: string[];
	activeCueRunCount?: number;
	activeGroupChatCount?: number;
}

export interface CueModalData {
	/** Tab the modal opens on. Values match `CueModalTab` in
	 *  `components/CueModal/CueModalHeader.tsx` and the `cue` entry in
	 *  `shared/uiSurfaces.ts`. */
	initialTab?:
		| 'dashboard'
		| 'scheduled'
		| 'pipeline'
		| 'pipeline-list'
		| 'activity'
		| 'backup'
		| 'safety';
	/**
	 * Agent to highlight and scroll to in the dashboard's session table.
	 *
	 * The Left Bar's per-agent "Configure Maestro Cue" opens a table of EVERY
	 * Cue-enabled agent, so without this the menu item promises one agent and
	 * delivers a list with nothing marking which row you asked for.
	 *
	 * Deliberately NOT a filter: cue.yaml is a per-PROJECT file and several
	 * agents can share one projectRoot, so narrowing the table to one agent
	 * would hide the sibling that actually owns the config - which is exactly
	 * the row that explains why this agent shows zero subscriptions.
	 *
	 * Optional: the keyboard shortcut, command palette and Settings entry
	 * points open the dashboard with no agent in hand and nothing to
	 * disambiguate.
	 */
	focusSessionId?: string;
	/** Optional runtime escalation ID to focus in CueEscalationDrawer when deep-linking. */
	escalationId?: string;
}

/** Cue YAML editor data */
export interface CueYamlEditorData {
	sessionId: string;
	projectRoot: string;
}

/** Worktree modal data (create/delete/PR) */
export interface WorktreeModalData {
	session: Session;
	/**
	 * PR only: the branch to open the PR from. Worktree children carry it on the
	 * session, but a plain git agent doesn't - the opener knows the live branch,
	 * so it passes it rather than making the modal host re-derive it.
	 */
	sourceBranch?: string;
}

/** Group chat modal data (delete/rename/edit) */
export interface GroupChatModalData {
	groupChatId: string;
}

/** Git diff preview data */
export interface GitDiffModalData {
	diff: string;
	/**
	 * Repo the diff was taken from, used to resolve files clicked inside the
	 * viewer and pin Studio working-tree mutations. Captured at open time so
	 * switching the active agent cannot retarget Stage/Revert/Commit.
	 */
	cwd?: string;
	/**
	 * Agent the diff was taken for: names it in the header and receives a review
	 * annotated in the viewer.
	 */
	sessionId?: string;
	/**
	 * Pinned SSH remote identity captured when the diff was fetched. `undefined`
	 * when opened against a local repository.
	 */
	sshRemoteId?: string;
}

export type GitDiffTarget = Omit<GitDiffModalData, 'diff'>;

/**
 * Git log viewer data. Optional: opened without it (keyboard shortcut, command
 * palette) the viewer follows the active agent. The Left Bar's right-click menu
 * passes an explicit target so it can show the log of an agent that isn't active.
 */
export interface GitLogModalData {
	cwd: string;
	sshRemoteId?: string;
	/** Agent the log belongs to, used to name it in the header. */
	sessionId?: string;
}

/** Git command runner data - which streaming operation the console modal runs */
export interface GitCommandRunnerData {
	sessionId: string;
	operation: GitStreamingOperation;
	/** Repo directory the command runs in (already resolved for terminal/worktree agents). */
	cwd: string;
	sshRemoteId?: string;
	/** Current branch, shown in the modal title. */
	branch?: string;
}

/** Branch switcher data - fuzzy branch picker for an agent's repo */
export interface BranchSwitcherModalData {
	sessionId: string;
	cwd: string;
	sshRemoteId?: string;
	currentBranch?: string;
}

/** Tour modal data */
export interface TourModalData {
	fromWizard: boolean;
}

/** Keyboard mastery celebration data */
export interface KeyboardMasteryData {
	level: number;
}

/** Batch Runner modal data - used to pre-seed the doc list when opened programmatically (e.g. from the inline wizard's "Start Auto Run" button). */
export interface BatchRunnerModalData {
	/** Document filenames (without `.md`) to pre-populate the run list with. When omitted, the run list opens empty. */
	presetDocuments?: string[];
}

// ============================================================================
// Modal ID Registry
// ============================================================================

/**
 * All modal identifiers in the application.
 *
 * Naming convention:
 * - Use camelCase
 * - Group related modals with common prefix (e.g., groupChat*, worktree*)
 */
export type ModalId =
	// Settings & Help
	| 'settings'
	| 'shortcutsHelp'
	| 'about'
	| 'feedback'
	| 'updateCheck'
	// Instance Management
	| 'newAgentChoice'
	| 'newInstance'
	| 'editAgent'
	| 'deleteAgent'
	| 'agentExport'
	| 'agentImport'
	| 'moveToHost'
	| 'addHostedAgent'
	| 'linkStation'
	| 'renameInstance'
	| 'agentError'
	| 'reauth'
	| 'accountSwitcher'
	| 'providerInstall'
	// Quick Actions
	| 'quickAction'
	| 'tabSwitcher'
	| 'crossTabSearch'
	// Recall (Encore: recall) - message search across every agent
	| 'recall'
	| 'fuzzyFileSearch'
	| 'promptComposer'
	// Tab Management
	| 'renameTab'
	| 'terminalStartupCommand'
	| 'snoozeTab'
	| 'modelEffort'
	| 'snoozedTabs'
	| 'promptLinks'
	// Group Management
	| 'renameGroup'
	// Session Operations
	| 'mergeSession'
	| 'sendToAgent'
	| 'agentSessions'
	// Batch & Auto Run
	| 'memoryViewer'
	| 'queueBrowser'
	| 'batchRunner'
	| 'autoRunSetup'
	| 'marketplace'
	// Worktree
	| 'worktreeConfig'
	| 'createWorktree'
	| 'createPR'
	| 'deleteWorktree'
	// Group Chat
	| 'newGroupChat'
	| 'deleteGroupChat'
	| 'renameGroupChat'
	| 'editGroupChat'
	| 'groupChatInfo'
	// Git
	| 'gitDiff'
	| 'gitLog'
	| 'gitCommandRunner'
	| 'branchSwitcher'
	// Wizard & Tour
	| 'wizardResume'
	| 'tour'
	// Did You Know
	| 'didYouKnow'
	// Debug & Dev
	| 'debugPackage'
	| 'debugApplicationStats'
	| 'debugAgentProbe'
	| 'widgetGallery'
	| 'profilingCapture'
	| 'playground'
	| 'logViewer'
	| 'processMonitor'
	| 'usageDashboard'
	| 'agentRunDashboard'
	// Confirmations
	| 'confirm'
	| 'quitConfirm'
	// Celebrations & Overlays
	| 'standingOvation'
	| 'firstRunCelebration'
	| 'keyboardMastery'
	| 'leaderboard'
	// Media
	| 'lightbox'
	// Symphony
	| 'symphony'
	// Platform Warnings
	| 'windowsWarning'
	// First-run typography chooser
	| 'typographyChoice'
	// Director's Notes
	| 'directorNotes'
	// Maestro Cue
	| 'cueModal'
	| 'cueYamlEditor'
	// Pianola (autonomous manager)
	| 'pianolaModal'
	// Computer History viewer
	| 'computerHistory'
	// Concerto (agent-composed views)
	| 'concertoStage'
	// Maestro Crew HQ (live stage, dossiers & watercooler)
	| 'crewHq';

// ============================================================================
// Destination surfaces (mutually exclusive)
// ============================================================================

/**
 * Destination surfaces: full-window views that are a PLACE YOU GO, not a dialog
 * you answer. Only one is ever open - opening any of them closes whichever
 * other one was up.
 *
 * Without this rule, every one of these surfaces had a fixed rank in
 * `MODAL_PRIORITIES`, so what you saw after a hotkey depended on which surface
 * happened to rank higher rather than on what you just asked for. Opening the
 * Usage Dashboard (540) while Director's Notes (848) was up rendered it BEHIND
 * the notes, and opening a main-panel destination (System Logs, Agent Sessions,
 * Memory) while any overlay was up changed nothing on screen at all. Both read
 * as a dead keystroke.
 *
 * Membership test: does it fill the window, own its own header/tabs, and is it
 * reachable on its own from a hotkey, the command palette, the Left Bar footer,
 * or `maestro-cli open`? Dialogs that answer a question ABOUT the surface
 * beneath them are not members and are meant to layer: confirmations, rename
 * prompts, the Cue YAML editor, the Playbook name box, the Usage Dashboard's
 * per-agent detail, the Symphony agent picker.
 *
 * `documentGraph` is a destination too but lives in `fileExplorerStore`, so it
 * registers itself through `registerExternalDestination` instead of appearing
 * here.
 */
export const DESTINATION_MODALS: ReadonlySet<ModalId> = new Set<ModalId>([
	// Full-window overlays
	'settings',
	'usageDashboard',
	'directorNotes',
	'symphony',
	'cueModal',
	'marketplace',
	'processMonitor',
	'computerHistory',
	// Main-panel destinations - these replace the whole center workspace, so an
	// overlay left open on top of one hides it completely.
	'logViewer',
	'agentSessions',
	'memoryViewer',
]);

/**
 * Shortcut ids that open a destination surface.
 *
 * The window-level keyboard handler blocks most shortcuts while a modal is up,
 * so a destination hotkey only reaches its branch if it is on that guard's
 * allowlist. The allowlist used to be a hardcoded chord test (Alt+Cmd plus
 * l/p/u/s), which let exactly three destinations through and killed the rest:
 * Director's Notes to Usage Dashboard worked, Usage Dashboard back to
 * Director's Notes did nothing, because `Opt+Cmd+U` matched the chord and
 * `Cmd+Shift+O` did not. Switching between two surfaces worked in one
 * direction only, which reads as a dead key.
 *
 * Derived from `UI_SURFACES` rather than hand-listed, so adding a destination
 * (or rebinding one) cannot silently drop it back out of the guard. A user who
 * rebinds a surface keeps a working hotkey, which a chord test cannot promise.
 */
export const DESTINATION_SHORTCUT_IDS: ReadonlySet<string> = new Set(
	UI_SURFACES.filter(
		(surface) => DESTINATION_MODALS.has(surface.modal as ModalId) && surface.shortcutId
	).map((surface) => surface.shortcutId as string)
);

/**
 * Destinations that are not modal-store entries (currently just the Document
 * Graph, which lives in `fileExplorerStore`). Each registered closer runs when
 * a `DESTINATION_MODALS` member opens, so an external surface obeys the same
 * one-at-a-time rule without this store having to import that one - which would
 * be a cycle, since the external store imports this one to close modal
 * destinations on its own way in.
 */
type DestinationCloser = () => void;
const externalDestinationClosers = new Set<DestinationCloser>();

/** Register an out-of-store destination. Returns an unregister function. */
export function registerExternalDestination(close: DestinationCloser): () => void {
	externalDestinationClosers.add(close);
	return () => externalDestinationClosers.delete(close);
}

/**
 * Close every open destination surface EXCEPT `keep`. Exported for stores that
 * own a destination of their own (see `registerExternalDestination`) and need
 * to clear the modal-store ones before opening it.
 */
export function closeOtherDestinations(keep?: ModalId): void {
	useModalStore.setState((state) => {
		let changed = false;
		const newModals = new Map(state.modals);
		for (const [id, entry] of newModals) {
			if (entry.open && id !== keep && DESTINATION_MODALS.has(id)) {
				newModals.set(id, { open: false, data: undefined });
				changed = true;
			}
		}
		return changed ? { modals: newModals } : state;
	});
}

/**
 * Type mapping from ModalId to its data type.
 * Modals not listed here have no associated data (just open/close).
 */
export interface ModalDataMap {
	settings: SettingsModalData;
	newInstance: NewInstanceModalData;
	editAgent: EditAgentModalData;
	quickAction: QuickActionModalData;
	confirm: ConfirmModalData;
	renameInstance: RenameInstanceModalData;
	renameTab: RenameTabModalData;
	snoozeTab: SnoozeTabModalData;
	promptLinks: PromptLinksModalData;
	modelEffort: ModelEffortModalData;
	terminalStartupCommand: TerminalStartupCommandModalData;
	renameGroup: RenameGroupModalData;
	agentSessions: AgentSessionsModalData;
	batchRunner: BatchRunnerModalData;
	wizardResume: WizardResumeModalData;
	agentError: AgentErrorModalData;
	reauth: ReauthModalData;
	accountSwitcher: AccountSwitcherModalData;
	providerInstall: ProviderInstallModalData;
	deleteAgent: DeleteAgentModalData;
	agentExport: AgentExportModalData;
	agentImport: AgentImportModalData;
	moveToHost: MoveToHostModalData;
	/**
	 * Present when opened from the Left Bar's right-click menu, naming the agent
	 * to configure. Absent when opened from the header or Settings, where the
	 * modal follows the active agent.
	 */
	worktreeConfig: WorktreeModalData;
	createWorktree: WorktreeModalData;
	createPR: WorktreeModalData;
	deleteWorktree: WorktreeModalData;
	deleteGroupChat: GroupChatModalData;
	renameGroupChat: GroupChatModalData;
	editGroupChat: GroupChatModalData;
	gitDiff: GitDiffModalData;
	gitLog: GitLogModalData;
	gitCommandRunner: GitCommandRunnerData;
	branchSwitcher: BranchSwitcherModalData;
	tour: TourModalData;
	didYouKnow: DidYouKnowData;
	standingOvation: StandingOvationData;
	firstRunCelebration: FirstRunCelebrationData;
	keyboardMastery: KeyboardMasteryData;
	lightbox: LightboxData;
	directorNotes: DirectorNotesData;
	cueModal: CueModalData;
	cueYamlEditor: CueYamlEditorData;
	quitConfirm: QuitConfirmModalData;
}

// Helper type to get data type for a modal ID
type ModalDataFor<T extends ModalId> = T extends keyof ModalDataMap ? ModalDataMap[T] : undefined;

// ============================================================================
// Store Types
// ============================================================================

interface ModalEntry<T = unknown> {
	open: boolean;
	data?: T;
}

interface ModalStoreState {
	modals: Map<ModalId, ModalEntry>;
	/** Whether the Prompt Composer is in full-screen ("expanded-expanded") mode. */
	promptComposerFullscreen: boolean;
}

interface ModalStoreActions {
	/**
	 * Open a modal, optionally with associated data.
	 * If the modal is already open, this updates its data.
	 */
	openModal: <T extends ModalId>(id: T, data?: ModalDataFor<T>) => void;

	/**
	 * Close a modal and clear its data.
	 */
	closeModal: (id: ModalId) => void;

	/**
	 * Toggle a modal's open state.
	 * If opening, you can provide data.
	 */
	toggleModal: <T extends ModalId>(id: T, data?: ModalDataFor<T>) => void;

	/**
	 * Update a modal's data without changing its open state.
	 */
	updateModalData: <T extends ModalId>(id: T, data: Partial<ModalDataFor<T>>) => void;

	/**
	 * Check if a modal is open.
	 */
	isOpen: (id: ModalId) => boolean;

	/**
	 * Get a modal's associated data.
	 */
	getData: <T extends ModalId>(id: T) => ModalDataFor<T> | undefined;

	/**
	 * Close all open modals.
	 */
	closeAll: () => void;

	/**
	 * Toggle the Prompt Composer between full-screen and windowed mode.
	 * Persists the preference so the next open restores the same size.
	 */
	togglePromptComposerFullscreen: () => void;

	/**
	 * Keyboard entry point for the open-composer hotkey. Opens the Prompt
	 * Composer when it's closed, otherwise cycles it between windowed and
	 * full-screen - so repeated presses switch sizes instead of doing nothing.
	 */
	cyclePromptComposer: () => void;
}

export type ModalStore = ModalStoreState & ModalStoreActions;

// ============================================================================
// Store Implementation
// ============================================================================

export const useModalStore = create<ModalStore>()((set, get) => ({
	modals: new Map(),
	promptComposerFullscreen: readStoredPromptComposerFullscreen(),

	openModal: (id, data) => {
		const isDestination = DESTINATION_MODALS.has(id);
		// Hand the window over from any non-modal destination (Document Graph)
		// before this one opens, so the two can't be up at once.
		if (isDestination && externalDestinationClosers.size > 0) {
			for (const close of externalDestinationClosers) close();
		}
		set((state) => {
			const current = state.modals.get(id);
			// Skip if already open with same data reference
			if (current?.open && current.data === data) return state;
			const newModals = new Map(state.modals);
			// One destination at a time - see DESTINATION_MODALS.
			if (isDestination) {
				for (const [openId, entry] of newModals) {
					if (entry.open && openId !== id && DESTINATION_MODALS.has(openId)) {
						newModals.set(openId, { open: false, data: undefined });
					}
				}
			}
			newModals.set(id, { open: true, data });
			// DEBUG: Trace rename modal open/close
			if (id === 'renameTab') {
				logger.info('[DEBUG renameTab] openModal called', undefined, {
					data,
					wasOpen: current?.open,
					hadData: !!current?.data,
				});
			}
			return { modals: newModals };
		});
	},

	closeModal: (id) => {
		set((state) => {
			const current = state.modals.get(id);
			// Skip if already closed (or never opened)
			if (!current?.open) return state;
			const newModals = new Map(state.modals);
			newModals.set(id, { open: false, data: undefined });
			// DEBUG: Trace rename modal close
			if (id === 'renameTab') {
				logger.info('[DEBUG renameTab] closeModal called', undefined, new Error().stack);
			}
			return { modals: newModals };
		});
	},

	toggleModal: (id, data) => {
		// Routed through open/close rather than flipping the entry inline, so a
		// toggled destination surface still evicts the other destinations.
		if (get().isOpen(id)) get().closeModal(id);
		else get().openModal(id, data);
	},

	updateModalData: (id, data) => {
		set((state) => {
			const current = state.modals.get(id);
			if (!current || !current.data) return state;
			const newModals = new Map(state.modals);
			const mergedData = Object.assign({}, current.data, data);
			newModals.set(id, {
				...current,
				data: mergedData,
			});
			return { modals: newModals };
		});
	},

	isOpen: (id) => {
		return get().modals.get(id)?.open ?? false;
	},

	getData: <T extends ModalId>(id: T) => {
		return get().modals.get(id)?.data as ModalDataFor<T> | undefined;
	},

	closeAll: () => {
		set((state) => {
			// Skip if no modals are open
			let anyOpen = false;
			for (const entry of state.modals.values()) {
				if (entry.open) {
					anyOpen = true;
					break;
				}
			}
			if (!anyOpen) return state;
			const newModals = new Map<ModalId, ModalEntry>();
			state.modals.forEach((_, id) => {
				newModals.set(id, { open: false, data: undefined });
			});
			return { modals: newModals };
		});
	},

	togglePromptComposerFullscreen: () => {
		set((state) => {
			const next = !state.promptComposerFullscreen;
			writeStoredPromptComposerFullscreen(next);
			return { promptComposerFullscreen: next };
		});
	},

	cyclePromptComposer: () => {
		const state = get();
		if (state.modals.get('promptComposer')?.open) {
			state.togglePromptComposerFullscreen();
		} else {
			state.openModal('promptComposer');
		}
	},
}));

// ============================================================================
// Selector Helpers
// ============================================================================

/**
 * Create a selector for a specific modal's open state.
 * Use this for granular subscriptions.
 *
 * @example
 * const settingsOpen = useModalStore(selectModalOpen('settings'));
 */
export const selectModalOpen =
	(id: ModalId) =>
	(state: ModalStore): boolean =>
		state.modals.get(id)?.open ?? false;

/**
 * Create a selector for a specific modal's data.
 *
 * @example
 * const settingsData = useModalStore(selectModalData('settings'));
 */
export const selectModalData =
	<T extends ModalId>(id: T) =>
	(state: ModalStore): ModalDataFor<T> | undefined =>
		state.modals.get(id)?.data as ModalDataFor<T> | undefined;

// ============================================================================
// Stable Action Helpers
// ============================================================================

const stableOpeners = new Map<ModalId, () => void>();
const stableClosers = new Map<ModalId, () => void>();

/**
 * Return a referentially stable callback that opens the given modal.
 * Preferred over inline `useCallback(() => useModalStore.getState().openModal(id), [])`.
 */
export function modalOpener(id: ModalId): () => void {
	let fn = stableOpeners.get(id);
	if (!fn) {
		fn = () => useModalStore.getState().openModal(id);
		stableOpeners.set(id, fn);
	}
	return fn;
}

/**
 * Return a referentially stable callback that closes the given modal.
 * Preferred over inline `useCallback(() => useModalStore.getState().closeModal(id), [])`.
 */
export function modalCloser(id: ModalId): () => void {
	let fn = stableClosers.get(id);
	if (!fn) {
		fn = () => useModalStore.getState().closeModal(id);
		stableClosers.set(id, fn);
	}
	return fn;
}

/** Open the standard confirmation dialog with a message and confirm callback. */
export function openConfirmModal(message: string, onConfirm: () => void): void {
	useModalStore.getState().openModal('confirm', { message, onConfirm });
}

// ============================================================================
// ModalContext Compatibility Layer (shrunk factory over modalStore primitives)
// ============================================================================

const OPEN_STATE_FIELDS = {
	settingsModalOpen: 'settings',
	newInstanceModalOpen: 'newInstance',
	editAgentModalOpen: 'editAgent',
	deleteAgentModalOpen: 'deleteAgent',
	shortcutsHelpOpen: 'shortcutsHelp',
	quickActionOpen: 'quickAction',
	aboutModalOpen: 'about',
	feedbackModalOpen: 'feedback',
	updateCheckModalOpen: 'updateCheck',
	leaderboardRegistrationOpen: 'leaderboard',
	logViewerOpen: 'logViewer',
	processMonitorOpen: 'processMonitor',
	usageDashboardOpen: 'usageDashboard',
	agentRunDashboardOpen: 'agentRunDashboard',
	playgroundOpen: 'playground',
	debugPackageModalOpen: 'debugPackage',
	debugApplicationStatsOpen: 'debugApplicationStats',
	debugAgentProbeOpen: 'debugAgentProbe',
	profilingCaptureOpen: 'profilingCapture',
	confirmModalOpen: 'confirm',
	quitConfirmModalOpen: 'quitConfirm',
	renameInstanceModalOpen: 'renameInstance',
	renameTabModalOpen: 'renameTab',
	renameGroupModalOpen: 'renameGroup',
	agentSessionsOpen: 'agentSessions',
	memoryViewerOpen: 'memoryViewer',
	queueBrowserOpen: 'queueBrowser',
	batchRunnerModalOpen: 'batchRunner',
	autoRunSetupModalOpen: 'autoRunSetup',
	marketplaceModalOpen: 'marketplace',
	wizardResumeModalOpen: 'wizardResume',
	worktreeConfigModalOpen: 'worktreeConfig',
	createWorktreeModalOpen: 'createWorktree',
	createPRModalOpen: 'createPR',
	deleteWorktreeModalOpen: 'deleteWorktree',
	tabSwitcherOpen: 'tabSwitcher',
	crossTabSearchOpen: 'crossTabSearch',
	fuzzyFileSearchOpen: 'fuzzyFileSearch',
	promptComposerOpen: 'promptComposer',
	mergeSessionModalOpen: 'mergeSession',
	sendToAgentModalOpen: 'sendToAgent',
	showNewGroupChatModal: 'newGroupChat',
	showGroupChatInfo: 'groupChatInfo',
	gitLogOpen: 'gitLog',
	tourOpen: 'tour',
	symphonyModalOpen: 'symphony',
	windowsWarningModalOpen: 'windowsWarning',
	typographyChoiceModalOpen: 'typographyChoice',
	directorNotesOpen: 'directorNotes',
	cueModalOpen: 'cueModal',
	cueYamlEditorOpen: 'cueYamlEditor',
	pianolaModalOpen: 'pianolaModal',
	computerHistoryOpen: 'computerHistory',
	concertoStageOpen: 'concertoStage',
	crewHqOpen: 'crewHq',
} as const satisfies Record<string, ModalId>;

type OpenStateFields = Record<keyof typeof OPEN_STATE_FIELDS, boolean>;
type GeneratedBoolSetters = {
	[K in keyof typeof OPEN_STATE_FIELDS as `set${Capitalize<K>}`]: (open: boolean) => void;
};

function setNullableSession(
	id:
		| 'editAgent'
		| 'deleteAgent'
		| 'worktreeConfig'
		| 'createWorktree'
		| 'createPR'
		| 'deleteWorktree',
	session: Session | null
) {
	const store = useModalStore.getState();
	if (session) store.openModal(id, { session });
	else store.closeModal(id);
}

function setNullableGroupChatId(
	id: 'deleteGroupChat' | 'renameGroupChat' | 'editGroupChat',
	groupChatId: string | null
) {
	const store = useModalStore.getState();
	if (groupChatId) store.openModal(id, { groupChatId });
	else store.closeModal(id);
}

function patchOrOpen<T extends 'renameInstance' | 'renameTab' | 'renameGroup'>(
	id: T,
	patch: Partial<ModalDataFor<T>>,
	defaults: ModalDataFor<T>
) {
	const store = useModalStore.getState();
	if (store.getData(id)) store.updateModalData(id, patch);
	else store.openModal(id, { ...defaults, ...patch });
}

function openWithFallback<T extends 'renameInstance' | 'renameTab' | 'renameGroup'>(
	id: T,
	open: boolean,
	defaults: ModalDataFor<T>
) {
	const store = useModalStore.getState();
	if (!open) store.closeModal(id);
	else store.openModal(id, store.getData(id) ?? defaults);
}

const RENAME_INSTANCE_DEFAULT: RenameInstanceModalData = { sessionId: '', value: '' };
const RENAME_TAB_DEFAULT: RenameTabModalData = { tabId: '', initialName: '' };
const RENAME_GROUP_DEFAULT: RenameGroupModalData = { groupId: '', value: '', emoji: '📂' };

const simpleBoolActions = Object.fromEntries(
	Object.entries(OPEN_STATE_FIELDS).map(([field, id]) => [
		`set${field[0].toUpperCase()}${field.slice(1)}`,
		(open: boolean) => {
			const store = useModalStore.getState();
			if (open) store.openModal(id);
			else store.closeModal(id);
		},
	])
) as GeneratedBoolSetters;

/**
 * Legacy compatibility shim over `useModalStore.getState()`.
 * Prefer calling `useModalStore.getState().openModal(...)` / `closeModal(...)` directly in new code.
 */
export function getModalActions() {
	const open = <T extends ModalId>(id: T, data?: ModalDataFor<T>) =>
		useModalStore.getState().openModal(id, data);
	const close = (id: ModalId) => useModalStore.getState().closeModal(id);
	const update = <T extends ModalId>(id: T, data: Partial<ModalDataFor<T>>) =>
		useModalStore.getState().updateModalData(id, data);

	return {
		...simpleBoolActions,
		setSettingsModalOpen: (isOpen: boolean) =>
			isOpen ? open('settings', { tab: undefined }) : close('settings'),
		setSettingsTab: (tab: SettingsTab) => update('settings', { tab }),
		openSettings: (tab?: SettingsTab, settingId?: string) => open('settings', { tab, settingId }),
		closeSettings: () => close('settings'),
		setNewInstanceModalOpen: (isOpen: boolean) =>
			isOpen ? open('newInstance', { duplicatingSessionId: null }) : close('newInstance'),
		setDuplicatingSessionId: (duplicatingSessionId: string | null) =>
			update('newInstance', { duplicatingSessionId }),
		setEditAgentSession: (session: Session | null) => setNullableSession('editAgent', session),
		setDeleteAgentSession: (session: Session | null) => setNullableSession('deleteAgent', session),
		setShortcutsSearchQuery: (_query: string) => {
			/* no-op, query is local state */
		},
		setQuickActionOpen: (isOpen: boolean, mode?: 'main' | 'move-to-group' | 'agents') =>
			isOpen ? open('quickAction', { initialMode: mode ?? 'main' }) : close('quickAction'),
		setQuickActionInitialMode: (initialMode: 'main' | 'move-to-group' | 'agents') =>
			update('quickAction', { initialMode }),
		setLightboxImage: (image: string | null) => {
			if (!image) {
				close('lightbox');
				return;
			}
			const current = useModalStore.getState().getData('lightbox');
			open('lightbox', {
				image,
				images: current?.images ?? [],
				source: current?.source ?? 'history',
				isGroupChat: current?.isGroupChat ?? false,
				allowDelete: current?.allowDelete ?? false,
			});
		},
		setLightboxImages: (images: string[]) => update('lightbox', { images }),
		setLightboxSource: (source: 'staged' | 'history') => update('lightbox', { source }),
		setLightboxIsGroupChat: (isGroupChat: boolean) => update('lightbox', { isGroupChat }),
		setLightboxAllowDelete: (allowDelete: boolean) => update('lightbox', { allowDelete }),
		setStandingOvationData: (data: StandingOvationData | null) =>
			data ? open('standingOvation', data) : close('standingOvation'),
		setFirstRunCelebrationData: (data: FirstRunCelebrationData | null) =>
			data ? open('firstRunCelebration', data) : close('firstRunCelebration'),
		setPendingKeyboardMasteryLevel: (level: number | null) =>
			level !== null ? open('keyboardMastery', { level }) : close('keyboardMastery'),
		setConfirmModalMessage: (message: string) => update('confirm', { message }),
		setConfirmModalOnConfirm: (fn: (() => void) | null) =>
			fn ? update('confirm', { onConfirm: fn }) : null,
		showConfirmation: openConfirmModal,
		closeConfirmation: () => close('confirm'),
		setQuitConfirmModalOpen: (isOpen: boolean, data?: QuitConfirmModalData) =>
			isOpen ? open('quitConfirm', data) : close('quitConfirm'),
		setRenameInstanceModalOpen: (isOpen: boolean) =>
			openWithFallback('renameInstance', isOpen, RENAME_INSTANCE_DEFAULT),
		setRenameInstanceValue: (value: string) =>
			patchOrOpen('renameInstance', { value }, RENAME_INSTANCE_DEFAULT),
		setRenameInstanceSessionId: (sessionId: string | null) => {
			if (!sessionId) return;
			const current = useModalStore.getState().getData('renameInstance');
			open('renameInstance', { sessionId, value: current?.value ?? '' });
		},
		setRenameTabModalOpen: (isOpen: boolean) =>
			openWithFallback('renameTab', isOpen, RENAME_TAB_DEFAULT),
		setRenameTabId: (tabId: string | null) => {
			if (!tabId) return;
			const current = useModalStore.getState().getData('renameTab');
			open('renameTab', { tabId, initialName: current?.initialName ?? '' });
		},
		setRenameTabInitialName: (initialName: string) =>
			patchOrOpen('renameTab', { initialName }, RENAME_TAB_DEFAULT),
		openTerminalStartupCommandModal: (data: TerminalStartupCommandModalData) =>
			open('terminalStartupCommand', data),
		closeTerminalStartupCommandModal: () => close('terminalStartupCommand'),
		setRenameGroupModalOpen: (isOpen: boolean) =>
			openWithFallback('renameGroup', isOpen, RENAME_GROUP_DEFAULT),
		setRenameGroupId: (groupId: string | null) => {
			if (!groupId) return;
			const current = useModalStore.getState().getData('renameGroup');
			open('renameGroup', {
				groupId,
				value: current?.value ?? '',
				emoji: current?.emoji ?? '📂',
				icon: current?.icon,
				color: current?.color,
			});
		},
		setRenameGroupValue: (value: string) =>
			patchOrOpen('renameGroup', { value }, RENAME_GROUP_DEFAULT),
		setRenameGroupEmoji: (emoji: string) =>
			patchOrOpen('renameGroup', { emoji }, RENAME_GROUP_DEFAULT),
		setRenameGroupIcon: (icon: string | undefined) =>
			patchOrOpen('renameGroup', { icon }, RENAME_GROUP_DEFAULT),
		setRenameGroupColor: (color: string | undefined) =>
			patchOrOpen('renameGroup', { color }, RENAME_GROUP_DEFAULT),
		setAgentSessionsOpen: (isOpen: boolean) =>
			isOpen ? open('agentSessions', { activeAgentSessionId: null }) : close('agentSessions'),
		setActiveAgentSessionId: (activeAgentSessionId: string | null) =>
			update('agentSessions', { activeAgentSessionId }),
		setBatchRunnerModalOpen: (isOpen: boolean) =>
			isOpen ? open('batchRunner', {}) : close('batchRunner'),
		openBatchRunnerWithPresets: (presetDocuments: string[]) =>
			open('batchRunner', { presetDocuments }),
		setWizardResumeState: (state: SerializableWizardState | null) =>
			state ? open('wizardResume', { state }) : close('wizardResume'),
		setAgentErrorModalSessionId: (sessionId: string | null) =>
			sessionId ? open('agentError', { sessionId }) : close('agentError'),
		showHistoricalAgentError: (sessionId: string, error: AgentError) =>
			open('agentError', { sessionId, historicalError: error }),
		openReauthModal: (data: ReauthModalData) => open('reauth', data),
		closeReauthModal: () => close('reauth'),
		openProviderInstallModal: (data: ProviderInstallModalData) => open('providerInstall', data),
		closeProviderInstallModal: () => close('providerInstall'),
		setWorktreeConfigSession: (session: Session | null) =>
			setNullableSession('worktreeConfig', session),
		setCreateWorktreeSession: (session: Session | null) =>
			setNullableSession('createWorktree', session),
		setCreatePRSession: (session: Session | null) => setNullableSession('createPR', session),
		setDeleteWorktreeSession: (session: Session | null) =>
			setNullableSession('deleteWorktree', session),
		setShowDeleteGroupChatModal: (id: string | null) =>
			setNullableGroupChatId('deleteGroupChat', id),
		setShowRenameGroupChatModal: (id: string | null) =>
			setNullableGroupChatId('renameGroupChat', id),
		setShowEditGroupChatModal: (id: string | null) => setNullableGroupChatId('editGroupChat', id),
		setGitDiffPreview: (diff: string | null, target?: GitDiffTarget) =>
			diff ? open('gitDiff', { diff, ...target }) : close('gitDiff'),
		openGitCommandRunner: (data: GitCommandRunnerData) => open('gitCommandRunner', data),
		closeGitCommandRunner: () => close('gitCommandRunner'),
		openBranchSwitcher: (data: BranchSwitcherModalData) => open('branchSwitcher', data),
		closeBranchSwitcher: () => close('branchSwitcher'),
		setTourOpen: (isOpen: boolean) =>
			isOpen ? open('tour', { fromWizard: false }) : close('tour'),
		setTourFromWizard: (fromWizard: boolean) => update('tour', { fromWizard }),
		openCueModalWithTab: (
			tab: NonNullable<CueModalData['initialTab']>,
			focusSessionId?: string,
			escalationId?: string
		) => open('cueModal', { initialTab: tab, focusSessionId, escalationId }),
		openCueYamlEditor: (sessionId: string, projectRoot: string) =>
			open('cueYamlEditor', { sessionId, projectRoot }),
		closeCueYamlEditor: () => close('cueYamlEditor'),
		toggleConcertoStage: () => useModalStore.getState().toggleModal('concertoStage'),
		toggleCrewHq: () => useModalStore.getState().toggleModal('crewHq'),
	};
}

/**
 * Legacy compatibility hook exposing modal open flags, modal data, and actions.
 * New code should subscribe via `useModalStore(selectModalOpen('...'))` directly.
 */
export function useModalActions() {
	const modals = useModalStore((s) => s.modals);
	const data = <T extends ModalId>(id: T) => modals.get(id)?.data as ModalDataFor<T> | undefined;

	const openStates = Object.fromEntries(
		Object.entries(OPEN_STATE_FIELDS).map(([field, id]) => [field, modals.get(id)?.open ?? false])
	) as OpenStateFields;

	const settingsData = data('settings');
	const newInstanceData = data('newInstance');
	const lightboxData = data('lightbox');
	const confirmData = data('confirm');
	const renameInstanceData = data('renameInstance');
	const renameTabData = data('renameTab');
	const renameGroupData = data('renameGroup');
	const createPRData = data('createPR');
	const gitDiffData = data('gitDiff');
	const cueYamlEditorData = data('cueYamlEditor');

	return {
		...getModalActions(),
		...openStates,
		settingsTab: settingsData?.tab,
		settingsPromptId: settingsData?.promptId,
		settingsSettingId: settingsData?.settingId,
		settingsNavigationRequest: settingsData,
		duplicatingSessionId: newInstanceData?.duplicatingSessionId ?? null,
		newInstancePresetGroupId: newInstanceData?.presetGroupId ?? null,
		newInstancePresetWorkingDir: newInstanceData?.presetWorkingDir ?? null,
		newInstancePresetSshRemoteId: newInstanceData?.presetSshRemoteId ?? null,
		editAgentSession: data('editAgent')?.session ?? null,
		deleteAgentSession: data('deleteAgent')?.session ?? null,
		quickActionInitialMode: data('quickAction')?.initialMode ?? 'main',
		lightboxImage: lightboxData?.image ?? null,
		lightboxImages: lightboxData?.images ?? [],
		lightboxIsGroupChat: lightboxData?.isGroupChat ?? false,
		lightboxAllowDelete: lightboxData?.allowDelete ?? false,
		standingOvationData: data('standingOvation') ?? null,
		firstRunCelebrationData: data('firstRunCelebration') ?? null,
		pendingKeyboardMasteryLevel: data('keyboardMastery')?.level ?? null,
		confirmModalMessage: confirmData?.message ?? '',
		confirmModalOnConfirm: confirmData?.onConfirm ?? null,
		confirmModalTitle: confirmData?.title,
		confirmModalDestructive: confirmData?.destructive,
		activeTerminalTasks: (data('quitConfirm')?.activeTerminalTasks as string[]) ?? [],
		renameInstanceValue: renameInstanceData?.value ?? '',
		renameInstanceSessionId: renameInstanceData?.sessionId ?? null,
		renameTabId: renameTabData?.tabId ?? null,
		renameTabInitialName: renameTabData?.initialName ?? '',
		renameGroupId: renameGroupData?.groupId ?? null,
		renameGroupValue: renameGroupData?.value ?? '',
		renameGroupEmoji: renameGroupData?.emoji ?? '📂',
		renameGroupIcon: renameGroupData?.icon,
		renameGroupColor: renameGroupData?.color,
		activeAgentSessionId: data('agentSessions')?.activeAgentSessionId ?? null,
		wizardResumeState: data('wizardResume')?.state ?? null,
		agentErrorModalSessionId: data('agentError')?.sessionId ?? null,
		reauthModalData: data('reauth') ?? null,
		createWorktreeSession: data('createWorktree')?.session ?? null,
		createPRSession: createPRData?.session ?? null,
		createPRSourceBranch: createPRData?.sourceBranch,
		deleteWorktreeSession: data('deleteWorktree')?.session ?? null,
		showDeleteGroupChatModal: data('deleteGroupChat')?.groupChatId ?? null,
		showRenameGroupChatModal: data('renameGroupChat')?.groupChatId ?? null,
		showEditGroupChatModal: data('editGroupChat')?.groupChatId ?? null,
		gitDiffPreview: gitDiffData?.diff ?? null,
		gitDiffCwd: gitDiffData?.cwd ?? null,
		gitLogTarget: data('gitLog') ?? null,
		tourFromWizard: data('tour')?.fromWizard ?? false,
		cueYamlEditorSessionId: cueYamlEditorData?.sessionId ?? null,
		cueYamlEditorProjectRoot: cueYamlEditorData?.projectRoot ?? null,
	};
}
