import { lazy, memo } from 'react';
import { LazyBoundary } from '../LazyBoundary';
import type {
	AdditionalDirectory,
	AITab,
	ModalSaveOutcome,
	Theme,
	Session,
	ToolType,
} from '../../types';

// Lazy-loaded Session Management Modal Components (never open at cold start)
const NewInstanceModal = lazy(() =>
	import('../NewInstanceModal').then((m) => ({ default: m.NewInstanceModal }))
);
const EditAgentModal = lazy(() =>
	import('../NewInstanceModal').then((m) => ({ default: m.EditAgentModal }))
);
const NewAgentChoiceModal = lazy(() =>
	import('../NewAgentChoiceModal').then((m) => ({ default: m.NewAgentChoiceModal }))
);
const RenameSessionModal = lazy(() =>
	import('../RenameSessionModal').then((m) => ({ default: m.RenameSessionModal }))
);
const RenameTabModal = lazy(() =>
	import('../RenameTabModal').then((m) => ({ default: m.RenameTabModal }))
);
const TerminalTabRenameModal = lazy(() =>
	import('../TerminalTabRenameModal').then((m) => ({ default: m.TerminalTabRenameModal }))
);
const TerminalStartupCommandModal = lazy(() =>
	import('../TerminalStartupCommandModal').then((m) => ({
		default: m.TerminalStartupCommandModal,
	}))
);
import { getTerminalTabDisplayName } from '../../utils/terminalTabHelpers';
import { useModalStore, selectModalOpen, selectModalData } from '../../stores/modalStore';
import { useTabStore } from '../../stores/tabStore';
import { useSessionStore } from '../../stores/sessionStore';
import type { CodexTransport } from '../../../shared/codexTransport';
import type { HarnessControlMode } from '../../../shared/maestro-lib/providers/native-control';
import type { AcpPresetId } from '../../../shared/acp/presets';
import type { CodexCyberAccessProgram } from '../../../shared/codexCyberAccess';

/** Shared callback signature for creating a new agent session. */
export type CreateSessionHandler = (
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
	harnessControlMode?: HarnessControlMode,
	/** Permission mode for the fresh initial tab; omitted for ordinary new agents. */
	permissionMode?: AITab['permissionMode'],
	/** Codex only: the Daybreak program every turn requests. `undefined` is Codex default. */
	cyberAccessProgram?: CodexCyberAccessProgram,
	/** ACP only: the known agent this one was set up from. */
	acpPresetId?: AcpPresetId
) => void;

/** Shared callback signature for saving edits to an existing agent session. */
export type SaveEditAgentHandler = (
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

/** Shared callback signature for saving a renamed tab. */
export type RenameTabHandler = (newName: string) => Promise<ModalSaveOutcome>;

/**
 * Props for the AppSessionModals component
 */
export interface AppSessionModalsProps {
	theme: Theme;
	sessions: Session[];
	activeSessionId: string;
	activeSession: Session | null;

	// NewInstanceModal
	newInstanceModalOpen: boolean;
	onCloseNewInstanceModal: () => void;
	onCreateSession: CreateSessionHandler;
	existingSessions: Session[];
	sourceSession?: Session; // For agent duplication
	newInstancePresetGroupId?: string | null; // Group to place the new agent in
	newInstancePresetWorkingDir?: string | null; // Working directory to seed the new agent with
	newInstancePresetSshRemoteId?: string | null; // SSH remote the seeded working directory is on

	// EditAgentModal
	editAgentModalOpen: boolean;
	onCloseEditAgentModal: () => void;
	onSaveEditAgent: SaveEditAgentHandler;
	editAgentSession: Session | null;

	// RenameSessionModal
	renameSessionModalOpen: boolean;
	renameSessionValue: string;
	setRenameSessionValue: (value: string) => void;
	onCloseRenameSessionModal: () => void;
	setSessions: React.Dispatch<React.SetStateAction<Session[]>>;
	renameSessionTargetId: string | null;
	onAfterRename?: (latestSessions?: Session[]) => void;

	// RenameTabModal
	renameTabModalOpen: boolean;
	renameTabId: string | null;
	renameTabInitialName: string;
	onCloseRenameTabModal: () => void;
	onRenameTab: RenameTabHandler;
	onAutoNameTab: () => void;

	// NewAgentChoiceModal
	onOpenManualSetup: () => void;
	onOpenWizardSetup: () => void;
	wizardAvailable: boolean;
}

/**
 * AppSessionModals - Renders session management modals
 *
 * Contains:
 * - NewInstanceModal: Create new agent session
 * - EditAgentModal: Edit existing agent settings
 * - RenameSessionModal: Rename an agent session
 * - RenameTabModal: Rename a conversation tab
 */
export const AppSessionModals = memo(function AppSessionModals({
	theme,
	sessions,
	activeSessionId,
	activeSession,
	// NewInstanceModal
	newInstanceModalOpen,
	onCloseNewInstanceModal,
	onCreateSession,
	existingSessions,
	sourceSession,
	newInstancePresetGroupId,
	newInstancePresetWorkingDir,
	newInstancePresetSshRemoteId,
	// EditAgentModal
	editAgentModalOpen,
	onCloseEditAgentModal,
	onSaveEditAgent,
	editAgentSession,
	// RenameSessionModal
	renameSessionModalOpen,
	renameSessionValue,
	setRenameSessionValue,
	onCloseRenameSessionModal,
	setSessions,
	renameSessionTargetId,
	onAfterRename,
	// RenameTabModal
	renameTabModalOpen,
	renameTabId,
	renameTabInitialName,
	onCloseRenameTabModal,
	onRenameTab,
	onAutoNameTab,
	// NewAgentChoiceModal
	onOpenManualSetup,
	onOpenWizardSetup,
	wizardAvailable,
}: AppSessionModalsProps) {
	// Determine if the rename modal is for a terminal tab or an AI tab
	const terminalTabs = activeSession?.terminalTabs ?? [];
	const renamingTerminalTab = renameTabId ? terminalTabs.find((t) => t.id === renameTabId) : null;
	const renamingTerminalTabIndex = renamingTerminalTab
		? terminalTabs.findIndex((t) => t.id === renameTabId)
		: -1;
	// A rename targeting a tiled group id reuses the same modal with a group-aware title.
	const renamingGroup = renameTabId
		? activeSession?.tabGroups?.find((g) => g.id === renameTabId)
		: undefined;

	const newAgentChoiceOpen = useModalStore(selectModalOpen('newAgentChoice'));
	const closeNewAgentChoice = () => useModalStore.getState().closeModal('newAgentChoice');

	const startupCommandOpen = useModalStore(selectModalOpen('terminalStartupCommand'));
	const startupCommandData = useModalStore(selectModalData('terminalStartupCommand'));
	const setTerminalTabStartupCommand = useTabStore((s) => s.setTerminalTabStartupCommand);
	const closeStartupCommandModal = () =>
		useModalStore.getState().closeModal('terminalStartupCommand');

	return (
		<>
			{/* --- NEW AGENT CHOICE MODAL --- */}
			{newAgentChoiceOpen && (
				<LazyBoundary>
					<NewAgentChoiceModal
						theme={theme}
						onClose={closeNewAgentChoice}
						onManualSetup={onOpenManualSetup}
						onWizardSetup={onOpenWizardSetup}
						wizardAvailable={wizardAvailable}
					/>
				</LazyBoundary>
			)}

			{/* --- NEW INSTANCE MODAL --- */}
			{newInstanceModalOpen && (
				<LazyBoundary>
					<NewInstanceModal
						isOpen={newInstanceModalOpen}
						onClose={onCloseNewInstanceModal}
						onCreate={onCreateSession}
						theme={theme}
						existingSessions={existingSessions}
						sourceSession={sourceSession}
						presetGroupId={newInstancePresetGroupId}
						presetWorkingDir={newInstancePresetWorkingDir}
						presetSshRemoteId={newInstancePresetSshRemoteId}
					/>
				</LazyBoundary>
			)}

			{/* --- EDIT AGENT MODAL --- */}
			{editAgentModalOpen && (
				<LazyBoundary>
					<EditAgentModal
						isOpen={editAgentModalOpen}
						onClose={onCloseEditAgentModal}
						onSave={onSaveEditAgent}
						theme={theme}
						session={editAgentSession}
						existingSessions={existingSessions}
					/>
				</LazyBoundary>
			)}

			{/* --- RENAME SESSION MODAL --- */}
			{renameSessionModalOpen && (
				<LazyBoundary>
					<RenameSessionModal
						theme={theme}
						value={renameSessionValue}
						setValue={setRenameSessionValue}
						onClose={onCloseRenameSessionModal}
						sessions={sessions}
						setSessions={setSessions}
						activeSessionId={activeSessionId}
						targetSessionId={renameSessionTargetId || undefined}
						onAfterRename={onAfterRename}
					/>
				</LazyBoundary>
			)}

			{/* --- RENAME TAB MODAL (AI tabs) --- */}
			{renameTabModalOpen && renameTabId && !renamingTerminalTab && (
				<LazyBoundary>
					<RenameTabModal
						theme={theme}
						initialName={renameTabInitialName}
						title={renamingGroup ? 'Rename Tab Group' : 'Rename Tab'}
						agentSessionId={
							activeSession?.aiTabs?.find((t) => t.id === renameTabId)?.agentSessionId
						}
						onClose={onCloseRenameTabModal}
						onRename={onRenameTab}
						onAutoName={renamingGroup ? undefined : onAutoNameTab}
						hasLogs={
							(activeSession?.aiTabs?.find((t) => t.id === renameTabId)?.logs?.length ?? 0) > 0
						}
					/>
				</LazyBoundary>
			)}

			{/* --- RENAME TERMINAL TAB MODAL --- */}
			{renameTabModalOpen && renamingTerminalTab && (
				<LazyBoundary>
					<TerminalTabRenameModal
						theme={theme}
						isOpen={true}
						currentName={renamingTerminalTab.name ?? null}
						defaultName={getTerminalTabDisplayName(renamingTerminalTab, renamingTerminalTabIndex)}
						onSave={onRenameTab}
						onClose={onCloseRenameTabModal}
					/>
				</LazyBoundary>
			)}

			{/* --- TERMINAL STARTUP COMMAND MODAL --- */}
			{startupCommandOpen && startupCommandData && (
				<LazyBoundary>
					<TerminalStartupCommandModal
						theme={theme}
						isOpen={true}
						initialCommand={startupCommandData.initialCommand}
						initialCwd={startupCommandData.initialCwd}
						defaultCwd={startupCommandData.defaultCwd}
						onSave={(command, cwd) => {
							setTerminalTabStartupCommand(
								startupCommandData.sessionId,
								startupCommandData.tabId,
								command,
								cwd
							);
							// Force immediate persistence so a quick quit after Save
							// doesn't lose the configuration to the 2s debounce. The
							// store mutation above is synchronous, so reading it back
							// here yields the post-mutation snapshot - pass it to flushNow
							// so the flush sees the new startup command instead of the
							// stale, pre-render sessions held by the persistence hook.
							onAfterRename?.(useSessionStore.getState().sessions);
						}}
						onClose={closeStartupCommandModal}
					/>
				</LazyBoundary>
			)}
		</>
	);
});
