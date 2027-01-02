import { OffboardingProgressHost } from './GroupLifecycle/OffboardingProgressHost';
import { useSettingsStore } from '../stores/settingsStore';
import { memo, useMemo, useSyncExternalStore } from 'react';
import { createRetryableLazy, LazyBoundary } from './LazyBoundary';
import {
	modalCloser,
	modalOpener,
	useModalStore,
	selectModalOpen,
	selectModalData,
} from '../stores/modalStore';
import { DraftMessagesModalHost } from './DraftMessagesModal';
import { SignInEverywhereModalHost } from './SignInEverywhereModal';
import { useFileExplorerStore } from '../stores/fileExplorerStore';
import { useTabStore } from '../stores/tabStore';
import { useMessageGistStore } from '../stores/messageGistStore';
import { useActiveSession } from '../hooks/session/useActiveSession';
import { OneTimeAnnouncementModal } from './OneTimeAnnouncementModal';
import { useSessionStore } from '../stores/sessionStore';
import { filterLiveAgents } from '../../shared/agentVisibility';
import { readLiftedTo } from '../../shared/maestro-lib/agents/lift-pointer';
import { notifyToast, useNotificationStore } from '../stores/notificationStore';
import { safeClipboardWrite } from '../utils/clipboard';
import { THEMES } from '../constants/themes';
import { usePluginContributions } from '../hooks/usePluginContributions';
import { mergePluginThemes } from '../utils/pluginThemes';
import { useProfilingAutoStop } from '../hooks/ui/useProfilingAutoStop';
import { useGitCommandRunNotifier } from '../hooks/git/useGitCommandRunNotifier';
import { gitRunKey } from '../stores/gitCommandRunStore';
import {
	selectCurrentOnboardingStep,
	useOnboardingSeriesStore,
} from '../stores/onboardingSeriesStore';
import { useImageAnnotatorStore } from './ImageAnnotator/imageAnnotatorStore';
import {
	finishHostFolderSelection,
	getHostFolderRequest,
	subscribeHostFolderRequest,
} from '../../web-desktop/remote-file-dialog';
import { useWizard } from './Wizard/WizardContext';
import { fileOpRemoteId, pathPickerRemoteId, UnresolvedRemoteError } from '../services/pathPicker';
import { closeAutoRunReview } from '../services/autoRunProgramme';
import { useAutoRunReviewAutoOpen } from '../hooks/batch/useAutoRunReviewAutoOpen';
import type { GistInfo } from './GistPublishModal';
import type { SymphonyContributionData } from './SymphonyModal';
import type { MindMapLayoutType } from './DocumentGraph/mindMapLayouts';
import type { UnifiedHistoryTabProps } from './DirectorNotes/UnifiedHistoryTab';

import { NotificationCenterHost } from './NotificationCenter';
import { LinkStationModalHost } from './LinkStationModal';
import { RemoteControlModalHost } from './RemoteControl/RemoteControlModalHost';
import type { UseLiveModeReturn } from '../hooks/remote/useLiveMode';
import { useRemoteAccessVisibility } from './RemoteDesktopAccess/useRemoteAccessVisibility';
const RemoteDesktopAccessModal = createRetryableLazy(async () => ({
	default: (await import('./RemoteDesktopAccess/RemoteDesktopAccessModal'))
		.RemoteDesktopAccessModal,
}));
const SeasonReviewModal = createRetryableLazy(async () => ({
	default: (await import('./SeasonReview/SeasonReviewModal')).SeasonReviewModal,
}));
const DebugPackageModal = createRetryableLazy(async () => ({
	default: (await import('./DebugPackageModal')).DebugPackageModal,
}));
const DebugApplicationStatsModal = createRetryableLazy(async () => ({
	default: (await import('./DebugApplicationStatsModal')).DebugApplicationStatsModal,
}));
const DebugAgentProbeModal = createRetryableLazy(async () => ({
	default: (await import('./DebugAgentProbeModal')).DebugAgentProbeModal,
}));
const WidgetGallery = createRetryableLazy(async () => ({
	default: (await import('./widgets/WidgetGallery')).WidgetGallery,
}));
const ProfilingCaptureModal = createRetryableLazy(async () => ({
	default: (await import('./ProfilingCaptureModal')).ProfilingCaptureModal,
}));
const DeclinedStepModal = createRetryableLazy(async () => ({
	default: (await import('./DeclinedStepModal')).DeclinedStepModal,
}));
const ProfilingStartModal = createRetryableLazy(async () => ({
	default: (await import('./ProfilingStartModal')).ProfilingStartModal,
}));
const WindowsWarningModal = createRetryableLazy(async () => ({
	default: (await import('./WindowsWarningModal')).WindowsWarningModal,
}));
const OnboardingSeriesHost = createRetryableLazy(async () => ({
	default: (await import('./OnboardingSeriesHost')).OnboardingSeriesHost,
}));
const AppOverlays = createRetryableLazy(async () => ({
	default: (await import('./AppOverlays')).AppOverlays,
}));
const GitPillModals = createRetryableLazy(async () => ({
	default: (await import('./GitPillModals')).GitPillModals,
}));
const PlaygroundPanel = createRetryableLazy(async () => ({
	default: (await import('./PlaygroundPanel')).PlaygroundPanel,
}));
const GistPublishModal = createRetryableLazy(async () => ({
	default: (await import('./GistPublishModal')).GistPublishModal,
}));
const DeleteAgentConfirmModal = createRetryableLazy(async () => ({
	default: (await import('./DeleteAgentConfirmModal')).DeleteAgentConfirmModal,
}));
const ImageAnnotator = createRetryableLazy(async () => ({
	default: (await import('./ImageAnnotator/ImageAnnotator')).ImageAnnotator,
}));
const MaestroWizard = createRetryableLazy(async () => ({
	default: (await import('./Wizard')).MaestroWizard,
}));
const WizardResumeModal = createRetryableLazy(async () => ({
	default: (await import('./Wizard')).WizardResumeModal,
}));
const TourOverlay = createRetryableLazy(async () => ({
	default: (await import('./Wizard/tour')).TourOverlay,
}));
const AutoRunProgrammeModal = createRetryableLazy(async () => ({
	default: (await import('./AutoRunProgramme')).AutoRunProgrammeModal,
}));
const HostFolderPicker = createRetryableLazy(async () => ({
	default: (await import('./HostFolderPicker')).HostFolderPicker,
}));
const AgentBundleModals = createRetryableLazy(async () => ({
	default: (await import('./Bundles/AgentBundleModals')).AgentBundleModals,
}));
const MoveToHostModalHost = createRetryableLazy(async () => ({
	default: (await import('./MoveToHostModal')).MoveToHostModalHost,
}));

import type {
	Theme,
	Session,
	Shortcut,
	AutoRunStats,
	EncoreFeatureFlags,
	FilePreviewTab,
} from '../types';
import type { FileTabInfo } from '../hooks/ui/useAppHandlers';
import type { MainPanelHandle } from './MainPanel';
import type { FileNode } from '../types/fileTree';
import { openUrl } from '../utils/openUrl';
import { logger } from '../utils/logger';
import { resolveFileReference } from '../utils/fileLinks/resolve';
import { getBasename } from '../../shared/formatters';
import { canOpenComputerHistory } from '../utils/computerHistoryAvailability';

// Lazy-loaded components (rarely-used heavy modals)
const DidYouKnowModal = createRetryableLazy(async () => ({
	default: (await import('./DidYouKnow')).DidYouKnowModal,
}));
const SettingsModal = createRetryableLazy(async () => ({
	default: (await import('./Settings/SettingsModal')).SettingsModal,
}));
const MarketplaceModal = createRetryableLazy(async () => ({
	default: (await import('./MarketplaceModal')).MarketplaceModal,
}));
const SymphonyModal = createRetryableLazy(async () => ({
	default: (await import('./SymphonyModal')).SymphonyModal,
}));
const DocumentGraphView = createRetryableLazy(async () => ({
	default: (await import('./DocumentGraph/DocumentGraphView')).DocumentGraphView,
}));
const DirectorNotesModal = createRetryableLazy(async () => ({
	default: (await import('./DirectorNotes')).DirectorNotesModal,
}));
const CueModal = createRetryableLazy(async () => ({
	default: (await import('./CueModal')).CueModal,
}));
const CueYamlEditor = createRetryableLazy(async () => ({
	default: (await import('./CueYamlEditor')).CueYamlEditor,
}));
const ComputerHistoryViewer = createRetryableLazy(async () => ({
	default: (await import('./ComputerHistory')).ComputerHistoryViewer,
}));
const CrewModal = createRetryableLazy(async () => ({
	default: (await import('./Crew/CrewModal')).CrewModal,
}));

function LazyModalErrorDialog({
	theme,
	label,
	onRetry,
	onDismiss,
}: {
	theme: Theme;
	label: string;
	onRetry: () => void;
	onDismiss?: () => void;
}) {
	return (
		<div
			role="dialog"
			aria-label={`Failed to load ${label}`}
			className="fixed inset-0 z-[150] flex items-center justify-center bg-black/50 p-4"
			onClick={
				onDismiss
					? () => {
							onRetry();
							onDismiss();
						}
					: undefined
			}
		>
			<div
				className="flex flex-col items-center gap-3 rounded-lg border px-5 py-4 text-center text-xs shadow-lg max-w-xs"
				style={{
					backgroundColor: theme.colors.bgSidebar,
					borderColor: theme.colors.border,
					color: theme.colors.textMain,
				}}
				onClick={(e) => e.stopPropagation()}
			>
				<span>Could not load {label}.</span>
				<div className="flex items-center gap-2">
					<button
						type="button"
						onClick={onRetry}
						className="px-2.5 py-1 rounded border text-xs font-medium hover:opacity-80 transition-opacity"
						style={{
							borderColor: theme.colors.border,
							color: theme.colors.textMain,
						}}
					>
						Retry
					</button>
					{onDismiss && (
						<button
							type="button"
							onClick={() => {
								onRetry();
								onDismiss();
							}}
							className="px-2.5 py-1 rounded text-xs font-medium hover:opacity-80 transition-opacity"
							style={{
								backgroundColor: theme.colors.bgActivity,
								color: theme.colors.textDim,
							}}
						>
							Dismiss
						</button>
					)}
				</div>
			</div>
		</div>
	);
}

function renderLazyModalErrorFallback(theme: Theme, label: string, onDismiss?: () => void) {
	return (retry: () => void) => (
		<LazyModalErrorDialog theme={theme} label={label} onRetry={retry} onDismiss={onDismiss} />
	);
}

function WizardLazyErrorFallback({ theme, onRetry }: { theme: Theme; onRetry: () => void }) {
	const { closeWizard } = useWizard();
	return (
		<LazyModalErrorDialog
			theme={theme}
			label="Maestro Wizard"
			onRetry={onRetry}
			onDismiss={closeWizard}
		/>
	);
}

/**
 * Props for the AppStandaloneModals component.
 *
 * Standalone modals self-source open/close state from modalStore, sessionStore,
 * fileExplorerStore, and tabStore. These props cover handlers and computed values
 * that originate in App.tsx hook calls.
 */
export interface AppStandaloneModalsProps {
	theme: Theme;

	// --- Remote Control ---
	liveMode: UseLiveModeReturn;

	// --- Debug / Playground ---
	onCloseDebugPackage: () => void;
	setSuppressWindowsWarning: (value: boolean) => void;
	enableBetaUpdates: boolean;
	setEnableBetaUpdates: (value: boolean) => void;

	// --- AppOverlays ---
	autoRunStats: AutoRunStats;
	onStandingOvationClose: () => void;
	onOpenLeaderboardRegistration: () => void;
	isLeaderboardRegistered: boolean;
	onFirstRunCelebrationClose: () => void;
	onKeyboardMasteryCelebrationClose: () => void;

	// --- Marketplace ---
	onMarketplaceImportComplete: (folderName: string) => Promise<void>;

	// --- Symphony ---
	setActiveSessionId: (id: string) => void;
	onStartContribution: (data: SymphonyContributionData) => Promise<void>;
	encoreFeatures: EncoreFeatureFlags;

	// --- Director's Notes ---
	onDirectorNotesResumeSession: NonNullable<UnifiedHistoryTabProps['onResumeSession']>;
	onFileClick: (node: FileNode, path: string) => void;

	// --- Cue ---
	shortcuts: Record<string, Shortcut>;

	// --- GistPublish ---
	gistPublishModalOpen: boolean;
	setGistPublishModalOpen: (open: boolean) => void;
	activeFileTab: FilePreviewTab | null;
	saveFileGistUrl: (filePath: string, gistInfo: GistInfo) => void;
	fileGistUrls: Record<string, GistInfo>;

	// --- DocumentGraph ---
	onOpenFileTab: (info: FileTabInfo) => void;
	mainPanelRef: React.RefObject<MainPanelHandle | null>;
	documentGraphShowExternalLinks: boolean;
	documentGraphConfirmClose: boolean;
	onExternalLinksChange: (value: boolean) => void;
	documentGraphMaxNodes: number;
	documentGraphPreviewCharLimit: number;
	onPreviewCharLimitChange: (value: number) => void;
	documentGraphLayoutType: MindMapLayoutType;
	onLayoutTypeChange: (type: MindMapLayoutType) => void;

	// --- DeleteAgent ---
	onPerformDeleteSession: (session: Session, eraseData: boolean) => void;
	onCloseDeleteAgentModal: () => void;

	// --- Settings ---
	onCloseSettings: () => void;
	hasNoAgents: boolean;
	setFlashNotification: (msg: string | null) => void;

	// --- Wizard ---
	wizardIsOpen: boolean;
	onWizardLaunchSession: (wantsTour: boolean) => Promise<void>;
	recordWizardStart: () => void;
	recordWizardResume: () => void;
	recordWizardAbandon: () => void;
	recordWizardComplete: (
		durationMs: number,
		conversationExchanges: number,
		phasesGenerated: number,
		tasksGenerated: number
	) => void;
	onWizardResume: () => void;
	onWizardStartFresh: () => void;
	onWizardResumeClose: () => void;

	// --- Tour ---
	setTourCompleted: (value: boolean) => void;
	tabShortcuts: Record<string, Shortcut>;
	recordTourStart: () => void;
	recordTourComplete: (stepsViewed: number) => void;
	recordTourSkip: (stepsViewed: number) => void;
}

function AppStandaloneModalsInner({
	theme,
	liveMode,
	// Debug / Playground
	onCloseDebugPackage,
	setSuppressWindowsWarning,
	enableBetaUpdates,
	setEnableBetaUpdates,
	// AppOverlays
	autoRunStats,
	onStandingOvationClose,
	onOpenLeaderboardRegistration,
	isLeaderboardRegistered,
	onFirstRunCelebrationClose,
	onKeyboardMasteryCelebrationClose,
	// Marketplace
	onMarketplaceImportComplete,
	// Symphony
	setActiveSessionId,
	onStartContribution,
	encoreFeatures,
	// Director's Notes
	onDirectorNotesResumeSession,
	onFileClick,
	// Cue
	shortcuts,
	// GistPublish
	gistPublishModalOpen,
	setGistPublishModalOpen,
	activeFileTab,
	saveFileGistUrl,
	fileGistUrls,
	// DocumentGraph
	onOpenFileTab,
	mainPanelRef,
	documentGraphShowExternalLinks,
	documentGraphConfirmClose,
	onExternalLinksChange,
	documentGraphMaxNodes,
	documentGraphPreviewCharLimit,
	onPreviewCharLimitChange,
	documentGraphLayoutType,
	onLayoutTypeChange,
	// DeleteAgent
	onPerformDeleteSession,
	onCloseDeleteAgentModal,
	// Settings
	onCloseSettings,
	hasNoAgents,
	setFlashNotification,
	// Wizard
	wizardIsOpen,
	onWizardLaunchSession,
	recordWizardStart,
	recordWizardResume,
	recordWizardAbandon,
	recordWizardComplete,
	onWizardResume,
	onWizardStartFresh,
	onWizardResumeClose,
	// Tour
	setTourCompleted,
	tabShortcuts,
	recordTourStart,
	recordTourComplete,
	recordTourSkip,
}: AppStandaloneModalsProps) {
	const notificationCenterEnabled = useSettingsStore((s) => s.notificationCenterEnabled);
	// Ends a performance capture before its trace buffer overflows. Lives here
	// because it has to be mounted for the whole life of the app - a recording
	// runs with the command palette closed.
	useProfilingAutoStop();

	// Self-source modal open states from stores (granular per-modal subscriptions)
	const debugPackageModalOpen = useModalStore(selectModalOpen('debugPackage'));
	const windowsWarningModalOpen = useModalStore(selectModalOpen('windowsWarning'));
	const debugApplicationStatsOpen = useModalStore(selectModalOpen('debugApplicationStats'));
	const debugAgentProbeOpen = useModalStore(selectModalOpen('debugAgentProbe'));
	const profilingCaptureOpen = useModalStore(selectModalOpen('profilingCapture'));
	const profilingStartOpen = useModalStore(selectModalOpen('profilingStart'));
	const declinedStepOpen = useModalStore(selectModalOpen('declinedStep'));
	const declinedStepData = useModalStore(selectModalData('declinedStep'));
	const playgroundOpen = useModalStore(selectModalOpen('playground'));
	const marketplaceModalOpen = useModalStore(selectModalOpen('marketplace'));
	const symphonyModalOpen = useModalStore(selectModalOpen('symphony'));
	const directorNotesOpen = useModalStore(selectModalOpen('directorNotes'));
	const cueModalOpen = useModalStore(selectModalOpen('cueModal'));
	const computerHistoryOpen = useModalStore(selectModalOpen('computerHistory'));
	const cueYamlEditorOpen = useModalStore(selectModalOpen('cueYamlEditor'));
	const cueYamlEditorData = useModalStore(selectModalData('cueYamlEditor'));
	const deleteAgentModalOpen = useModalStore(selectModalOpen('deleteAgent'));
	const deleteAgentSession = useModalStore(selectModalData('deleteAgent'))?.session ?? null;
	const settingsModalOpen = useModalStore(selectModalOpen('settings'));
	const settingsData = useModalStore(selectModalData('settings'));
	const wizardResumeModalOpen = useModalStore(selectModalOpen('wizardResume'));
	const wizardResumeState = useModalStore(selectModalData('wizardResume'))?.state ?? null;
	const tourOpen = useModalStore(selectModalOpen('tour'));
	const tourFromWizard = useModalStore(selectModalData('tour'))?.fromWizard ?? false;
	const didYouKnowOpen = useModalStore(selectModalOpen('didYouKnow'));
	const didYouKnowData = useModalStore(selectModalData('didYouKnow'));
	const crewHqOpen = useModalStore(selectModalOpen('crewHq'));
	const autoRunProgrammeOpen = useModalStore(selectModalOpen('autoRunProgramme'));
	// A finished run's review opens by itself, once the user is not typing.
	useAutoRunReviewAutoOpen();
	const widgetGalleryOpen = useModalStore(selectModalOpen('widgetGallery'));
	const agentExportOpen = useModalStore(selectModalOpen('agentExport'));
	const agentImportOpen = useModalStore(selectModalOpen('agentImport'));
	const moveToHostOpen = useModalStore(selectModalOpen('moveToHost'));
	const linkStationOpen = useModalStore(selectModalOpen('linkStation'));
	const remoteDesktopAccessOpen = useModalStore(selectModalOpen('remoteDesktopAccess'));
	const seasonReviewOpen = useModalStore(selectModalOpen('seasonReview'));
	useRemoteAccessVisibility();
	const gitRunnerOpen = useModalStore(selectModalOpen('gitCommandRunner'));
	const gitRunnerData = useModalStore(selectModalData('gitCommandRunner'));
	const branchSwitcherOpen = useModalStore(selectModalOpen('branchSwitcher'));
	const hasCelebrationOverlay = useModalStore(
		(s) =>
			Boolean(selectModalData('standingOvation')(s)) ||
			Boolean(selectModalData('firstRunCelebration')(s)) ||
			selectModalData('keyboardMastery')(s)?.level != null
	);
	const onboardingStep = useOnboardingSeriesStore(selectCurrentOnboardingStep);
	const imageAnnotatorOpen = useImageAnnotatorStore((s) => s.isOpen);
	const notificationCenterOpen = useNotificationStore((s) => s.notificationCenterOpen);
	const hostFolderPending = useSyncExternalStore(subscribeHostFolderRequest, getHostFolderRequest);

	// Keep background git pull/push completion notifications active even while
	// GitPillModals itself is lazily unloaded.
	useGitCommandRunNotifier(gitRunnerOpen && gitRunnerData ? gitRunKey(gitRunnerData) : null);

	// Self-source file explorer state
	const isGraphViewOpen = useFileExplorerStore((s) => s.isGraphViewOpen);
	const graphFocusFilePath = useFileExplorerStore((s) => s.graphFocusFilePath);
	const graphScopeFiles = useFileExplorerStore((s) => s.graphScopeFiles);
	const graphScopeDirectory = useFileExplorerStore((s) => s.graphScopeDirectory);
	const graphRootPath = useFileExplorerStore((s) => s.graphRootPath);
	const graphReturnTo = useFileExplorerStore((s) => s.graphReturnTo);

	// Self-source tab gist content
	const tabGistContent = useTabStore((s) => s.tabGistContent);

	// Self-source active session
	const activeSession = useActiveSession();

	// Typography chooser: "does this user already have agents" is what tells a
	// returning user from a fresh install, and it is the only signal that needs
	// no new persisted state. A returning user with every agent deleted gets the
	// new-user copy, which offers the same two choices - harmless either way.
	// Live agents only, like the empty state: a dormant Pianola does not count.
	const pianolaEnabled = useSettingsStore((s) => s.encoreFeatures.pianola);
	const hasAnySession = useSessionStore(
		(s) => filterLiveAgents(s.sessions, { pianola: pianolaEnabled }).length > 0
	);
	// Merge plugin-contributed themes into the picker list through the shared
	// contribution registry (built-in always wins an id collision). Identical to
	// THEMES when the plugins Encore flag is off (no contributions).
	const pluginContributions = usePluginContributions();
	const mergedThemes = useMemo(
		() => mergePluginThemes(THEMES, pluginContributions.themes),
		[pluginContributions.themes]
	);

	return (
		<>
			<LazyBoundary
				errorFallback={
					hostFolderPending
						? renderLazyModalErrorFallback(theme, 'Host Folder Picker', () =>
								finishHostFolderSelection(null)
							)
						: null
				}
			>
				{hostFolderPending && <HostFolderPicker theme={theme} />}
			</LazyBoundary>
			<LazyBoundary
				errorFallback={
					agentExportOpen || agentImportOpen
						? renderLazyModalErrorFallback(theme, 'Agent Bundle dialog', () => {
								useModalStore.getState().closeModal('agentExport');
								useModalStore.getState().closeModal('agentImport');
							})
						: null
				}
			>
				{(agentExportOpen || agentImportOpen) && <AgentBundleModals theme={theme} />}
			</LazyBoundary>
			<LazyBoundary
				errorFallback={
					moveToHostOpen
						? renderLazyModalErrorFallback(theme, 'Move to Host dialog', modalCloser('moveToHost'))
						: null
				}
			>
				{moveToHostOpen && <MoveToHostModalHost theme={theme} />}
			</LazyBoundary>
			<OffboardingProgressHost theme={theme} />
			{linkStationOpen && <LinkStationModalHost theme={theme} />}
			<RemoteControlModalHost
				theme={theme}
				{...liveMode}
				errorFallback={renderLazyModalErrorFallback(
					theme,
					'Remote Control',
					modalCloser('remoteControl')
				)}
			/>
			<LazyBoundary
				errorFallback={
					remoteDesktopAccessOpen
						? renderLazyModalErrorFallback(
								theme,
								'Remote Desktop Access',
								modalCloser('remoteDesktopAccess')
							)
						: null
				}
			>
				{remoteDesktopAccessOpen && <RemoteDesktopAccessModal theme={theme} />}
			</LazyBoundary>
			<LazyBoundary
				errorFallback={
					seasonReviewOpen
						? renderLazyModalErrorFallback(theme, 'Season in Review', modalCloser('seasonReview'))
						: null
				}
			>
				{seasonReviewOpen && <SeasonReviewModal theme={theme} />}
			</LazyBoundary>
			{notificationCenterEnabled && notificationCenterOpen && (
				<NotificationCenterHost theme={theme} />
			)}
			<DraftMessagesModalHost theme={theme} />
			<SignInEverywhereModalHost theme={theme} />
			<OneTimeAnnouncementModal theme={theme} />
			{/* --- DEBUG PACKAGE MODAL --- */}
			<LazyBoundary
				errorFallback={
					debugPackageModalOpen
						? renderLazyModalErrorFallback(theme, 'Debug Package dialog', onCloseDebugPackage)
						: null
				}
			>
				{debugPackageModalOpen && (
					<DebugPackageModal
						theme={theme}
						isOpen={debugPackageModalOpen}
						onClose={onCloseDebugPackage}
					/>
				)}
			</LazyBoundary>

			{/* --- WINDOWS WARNING MODAL --- */}
			<LazyBoundary
				errorFallback={
					windowsWarningModalOpen
						? renderLazyModalErrorFallback(
								theme,
								'Windows Warning dialog',
								modalCloser('windowsWarning')
							)
						: null
				}
			>
				{windowsWarningModalOpen && (
					<WindowsWarningModal
						theme={theme}
						isOpen={windowsWarningModalOpen}
						onClose={modalCloser('windowsWarning')}
						onSuppressFuture={setSuppressWindowsWarning}
						onOpenDebugPackage={modalOpener('debugPackage')}
						useBetaChannel={enableBetaUpdates}
						onSetUseBetaChannel={setEnableBetaUpdates}
					/>
				)}
			</LazyBoundary>

			{/* --- DID YOU KNOW --- */}
			<LazyBoundary
				errorFallback={
					didYouKnowOpen
						? renderLazyModalErrorFallback(theme, 'Did You Know', modalCloser('didYouKnow'))
						: null
				}
			>
				{didYouKnowOpen && (
					<DidYouKnowModal
						theme={theme}
						isOpen={didYouKnowOpen}
						startTipId={didYouKnowData?.startTipId}
						onClose={modalCloser('didYouKnow')}
					/>
				)}
			</LazyBoundary>

			{/* --- AUTO RUN PROGRAMME (opens when a run finishes and the user is free, or on request) --- */}
			<LazyBoundary
				errorFallback={
					autoRunProgrammeOpen
						? renderLazyModalErrorFallback(theme, 'Auto Run Programme', closeAutoRunReview)
						: null
				}
			>
				{autoRunProgrammeOpen && <AutoRunProgrammeModal theme={theme} />}
			</LazyBoundary>

			{/* --- FIRST-RUN SERIES: typography -> theme -> updates -> agent powers ---
			    One step on screen at a time; see OnboardingSeriesHost. */}
			<LazyBoundary
				errorFallback={
					onboardingStep !== null
						? renderLazyModalErrorFallback(theme, 'Onboarding', () =>
								useOnboardingSeriesStore.getState().stop()
							)
						: null
				}
			>
				{onboardingStep !== null && (
					<OnboardingSeriesHost
						theme={theme}
						themes={mergedThemes}
						isReturningUser={hasAnySession}
						onOpenSettings={(tab) => useModalStore.getState().openModal('settings', { tab })}
						hasActiveAgent={Boolean(activeSession)}
					/>
				)}
			</LazyBoundary>

			{/* --- CELEBRATION OVERLAYS --- */}
			<LazyBoundary
				errorFallback={
					hasCelebrationOverlay
						? renderLazyModalErrorFallback(theme, 'Celebration overlay', () => {
								onStandingOvationClose();
								onFirstRunCelebrationClose();
								onKeyboardMasteryCelebrationClose();
							})
						: null
				}
			>
				{hasCelebrationOverlay && (
					<AppOverlays
						theme={theme}
						cumulativeTimeMs={autoRunStats.cumulativeTimeMs}
						onCloseStandingOvation={onStandingOvationClose}
						onOpenLeaderboardRegistration={onOpenLeaderboardRegistration}
						isLeaderboardRegistered={isLeaderboardRegistered}
						onCloseFirstRun={onFirstRunCelebrationClose}
						onCloseKeyboardMastery={onKeyboardMasteryCelebrationClose}
					/>
				)}
			</LazyBoundary>

			{/* --- DEVELOPER PLAYGROUND --- */}
			<LazyBoundary
				errorFallback={
					playgroundOpen
						? renderLazyModalErrorFallback(theme, 'Developer Playground', modalCloser('playground'))
						: null
				}
			>
				{playgroundOpen && (
					<PlaygroundPanel
						theme={theme}
						themeMode={theme.mode}
						onClose={modalCloser('playground')}
					/>
				)}
			</LazyBoundary>

			{/* --- GIT PILL: STREAMING PULL/PUSH CONSOLE + BRANCH SWITCHER --- */}
			<LazyBoundary
				errorFallback={
					gitRunnerOpen || branchSwitcherOpen
						? renderLazyModalErrorFallback(theme, 'Git dialog', () => {
								useModalStore.getState().closeModal('gitCommandRunner');
								useModalStore.getState().closeModal('branchSwitcher');
							})
						: null
				}
			>
				{(gitRunnerOpen || branchSwitcherOpen) && <GitPillModals theme={theme} />}
			</LazyBoundary>

			{/* --- DEBUG: VIEW APPLICATION STATS --- */}
			<LazyBoundary
				errorFallback={
					debugApplicationStatsOpen
						? renderLazyModalErrorFallback(
								theme,
								'Application Stats',
								modalCloser('debugApplicationStats')
							)
						: null
				}
			>
				{debugApplicationStatsOpen && (
					<DebugApplicationStatsModal
						theme={theme}
						onClose={modalCloser('debugApplicationStats')}
					/>
				)}
			</LazyBoundary>

			{/* --- DEBUG: RE-PROBE AGENTS --- */}
			<LazyBoundary
				errorFallback={
					debugAgentProbeOpen
						? renderLazyModalErrorFallback(
								theme,
								'Agent Probe dialog',
								modalCloser('debugAgentProbe')
							)
						: null
				}
			>
				{debugAgentProbeOpen && (
					<DebugAgentProbeModal theme={theme} onClose={modalCloser('debugAgentProbe')} />
				)}
			</LazyBoundary>

			{/* --- DEBUG: WIDGET GALLERY (self-subscribes to the widgetGallery modal) --- */}
			<LazyBoundary
				errorFallback={
					widgetGalleryOpen
						? renderLazyModalErrorFallback(theme, 'Widget Gallery', modalCloser('widgetGallery'))
						: null
				}
			>
				{widgetGalleryOpen && <WidgetGallery theme={theme} />}
			</LazyBoundary>

			{/* --- PERFORMANCE PROFILING: START (time cap, target agent) --- */}
			<LazyBoundary
				errorFallback={
					profilingStartOpen
						? renderLazyModalErrorFallback(
								theme,
								'Start Performance Profiling',
								modalCloser('profilingStart')
							)
						: null
				}
			>
				{profilingStartOpen && (
					<ProfilingStartModal theme={theme} onClose={modalCloser('profilingStart')} />
				)}
			</LazyBoundary>

			{/* --- DECLINED STEP: WHAT GOES TO THE REFUSAL MODEL --- */}
			<LazyBoundary
				errorFallback={
					declinedStepOpen
						? renderLazyModalErrorFallback(
								theme,
								'Ask a Refusal model',
								modalCloser('declinedStep')
							)
						: null
				}
			>
				{declinedStepOpen && declinedStepData && (
					<DeclinedStepModal
						theme={theme}
						onClose={modalCloser('declinedStep')}
						{...declinedStepData}
					/>
				)}
			</LazyBoundary>

			{/* --- PERFORMANCE PROFILING: STOP + BUNDLE PROGRESS --- */}
			<LazyBoundary
				errorFallback={
					profilingCaptureOpen
						? renderLazyModalErrorFallback(
								theme,
								'Profiling Capture',
								modalCloser('profilingCapture')
							)
						: null
				}
			>
				{profilingCaptureOpen && (
					<ProfilingCaptureModal theme={theme} onClose={modalCloser('profilingCapture')} />
				)}
			</LazyBoundary>

			{/* --- MARKETPLACE MODAL (lazy-loaded) --- */}
			<LazyBoundary
				errorFallback={
					activeSession && activeSession.autoRunFolderPath && marketplaceModalOpen
						? renderLazyModalErrorFallback(theme, 'Marketplace', modalCloser('marketplace'))
						: null
				}
			>
				{activeSession && activeSession.autoRunFolderPath && marketplaceModalOpen && (
					<MarketplaceModal
						theme={theme}
						isOpen={marketplaceModalOpen}
						onClose={modalCloser('marketplace')}
						autoRunFolderPath={activeSession.autoRunFolderPath}
						sessionId={activeSession.id}
						sshRemoteId={pathPickerRemoteId(activeSession)}
						onImportComplete={onMarketplaceImportComplete}
					/>
				)}
			</LazyBoundary>

			{/* --- SYMPHONY MODAL (lazy-loaded) --- */}
			<LazyBoundary
				errorFallback={
					encoreFeatures.symphony && symphonyModalOpen
						? renderLazyModalErrorFallback(theme, 'Symphony', modalCloser('symphony'))
						: null
				}
			>
				{encoreFeatures.symphony && symphonyModalOpen && (
					<SymphonyModal
						theme={theme}
						isOpen={symphonyModalOpen}
						onClose={modalCloser('symphony')}
						onSelectSession={(sessionId) => {
							setActiveSessionId(sessionId);
							useModalStore.getState().closeModal('symphony');
						}}
						onStartContribution={onStartContribution}
					/>
				)}
			</LazyBoundary>

			{/* --- IMAGE ANNOTATOR MODAL --- */}
			{/* Self-sources isOpen / imageDataUrl / onSave from useImageAnnotatorStore.
			    Lazily mounted only while open so the drawing canvas stays off first paint. */}
			<LazyBoundary
				errorFallback={
					imageAnnotatorOpen
						? renderLazyModalErrorFallback(theme, 'Image Annotator', () =>
								useImageAnnotatorStore.getState().closeAnnotator()
							)
						: null
				}
			>
				{imageAnnotatorOpen && <ImageAnnotator theme={theme} />}
			</LazyBoundary>

			{/* --- DIRECTOR'S NOTES MODAL (lazy-loaded, Encore Feature) --- */}
			<LazyBoundary
				errorFallback={
					encoreFeatures.directorNotes && directorNotesOpen
						? renderLazyModalErrorFallback(theme, "Director's Notes", modalCloser('directorNotes'))
						: null
				}
			>
				{encoreFeatures.directorNotes && directorNotesOpen && (
					<DirectorNotesModal
						theme={theme}
						onClose={modalCloser('directorNotes')}
						onResumeSession={onDirectorNotesResumeSession}
						fileTree={activeSession?.fileTree}
						cwd={activeSession?.cwd}
						projectRoot={activeSession?.projectRoot || activeSession?.cwd}
						onFileClick={(path: string) => {
							// remarkFileLinks hands back a project-relative path for anything
							// it matched in the tree, so join it onto the root before the
							// reader sees it - a bare `Notes/Thing.md` opens nothing.
							const fullPath = resolveFileReference(
								activeSession?.projectRoot || activeSession?.cwd || '',
								path
							);
							onFileClick({ name: getBasename(fullPath), type: 'file' }, fullPath);
						}}
					/>
				)}
			</LazyBoundary>

			{/* --- MAESTRO CUE MODAL (lazy-loaded, Encore Feature) --- */}
			<LazyBoundary
				errorFallback={
					encoreFeatures.maestroCue && cueModalOpen
						? renderLazyModalErrorFallback(theme, 'Maestro Cue', modalCloser('cueModal'))
						: null
				}
			>
				{encoreFeatures.maestroCue && cueModalOpen && (
					<CueModal
						theme={theme}
						onClose={modalCloser('cueModal')}
						cueShortcutKeys={shortcuts.openCue?.keys}
					/>
				)}
			</LazyBoundary>

			{/* --- COMPUTER HISTORY VIEWER (lazy-loaded, Encore Feature, desktop only) --- */}
			<LazyBoundary
				errorFallback={
					canOpenComputerHistory(encoreFeatures) && computerHistoryOpen
						? renderLazyModalErrorFallback(
								theme,
								'Computer History Viewer',
								modalCloser('computerHistory')
							)
						: null
				}
			>
				{canOpenComputerHistory(encoreFeatures) && computerHistoryOpen && (
					<ComputerHistoryViewer theme={theme} onClose={modalCloser('computerHistory')} />
				)}
			</LazyBoundary>

			{/* --- MAESTRO CREW HQ (parked while Encore crew is enabled, outside MainPanel isolation) --- */}
			{encoreFeatures.crew && (
				<LazyBoundary
					errorFallback={
						crewHqOpen
							? renderLazyModalErrorFallback(theme, 'Maestro Crew HQ', modalCloser('crewHq'))
							: null
					}
				>
					<CrewModal theme={theme} isOpen={crewHqOpen} onClose={modalCloser('crewHq')} />
				</LazyBoundary>
			)}

			{/* --- MAESTRO CUE YAML EDITOR (standalone, lazy-loaded) --- */}
			<LazyBoundary
				errorFallback={
					encoreFeatures.maestroCue &&
					cueYamlEditorOpen &&
					cueYamlEditorData?.sessionId &&
					cueYamlEditorData?.projectRoot
						? renderLazyModalErrorFallback(theme, 'Cue YAML Editor', modalCloser('cueYamlEditor'))
						: null
				}
			>
				{encoreFeatures.maestroCue &&
					cueYamlEditorOpen &&
					cueYamlEditorData?.sessionId &&
					cueYamlEditorData?.projectRoot && (
						<CueYamlEditor
							key={cueYamlEditorData.sessionId}
							isOpen={true}
							onClose={modalCloser('cueYamlEditor')}
							projectRoot={cueYamlEditorData.projectRoot}
							sessionId={cueYamlEditorData.sessionId}
							theme={theme}
						/>
					)}
			</LazyBoundary>

			{/* --- GIST PUBLISH MODAL --- */}
			{/* Supports both file preview tabs and tab context gist publishing */}
			<LazyBoundary
				errorFallback={
					gistPublishModalOpen && (activeFileTab || tabGistContent)
						? renderLazyModalErrorFallback(theme, 'Gist Publish dialog', () => {
								setGistPublishModalOpen(false);
								useTabStore.getState().setTabGistContent(null);
							})
						: null
				}
			>
				{gistPublishModalOpen && (activeFileTab || tabGistContent) && (
					<GistPublishModal
						theme={theme}
						filename={
							tabGistContent?.filename ??
							(activeFileTab ? activeFileTab.name + activeFileTab.extension : 'conversation.md')
						}
						content={tabGistContent?.content ?? activeFileTab?.content ?? ''}
						sourceLogs={tabGistContent?.sourceLogs}
						onClose={() => {
							setGistPublishModalOpen(false);
							useTabStore.getState().setTabGistContent(null);
						}}
						onSuccess={(gistUrl, isPublic) => {
							const publishedAt = Date.now();
							const publishedFilePath =
								tabGistContent?.filePath ?? (tabGistContent ? undefined : activeFileTab?.path);
							if (publishedFilePath) {
								saveFileGistUrl(publishedFilePath, {
									gistUrl,
									isPublic,
									publishedAt,
								});
							}
							if (tabGistContent?.messageId) {
								useMessageGistStore.getState().setMessageGist(tabGistContent.messageId, {
									gistUrl,
									isPublic,
									publishedAt,
								});
							}
							safeClipboardWrite(gistUrl);
							logger.info(
								`${isPublic ? 'Public' : 'Secret'} gist published: ${gistUrl}`,
								'GistPublish'
							);
							notifyToast({
								type: 'success',
								title: 'Gist Published',
								message: `${isPublic ? 'Public' : 'Secret'} gist created! URL copied to clipboard.`,
								duration: 5000,
								actionUrl: gistUrl,
								actionLabel: 'Open Gist',
							});
							useTabStore.getState().setTabGistContent(null);
						}}
						existingGist={
							tabGistContent?.messageId
								? useMessageGistStore.getState().published[tabGistContent.messageId]
								: tabGistContent?.filePath
									? fileGistUrls[tabGistContent.filePath]
									: activeFileTab && !tabGistContent
										? fileGistUrls[activeFileTab.path]
										: undefined
						}
					/>
				)}
			</LazyBoundary>

			{/* --- DOCUMENT GRAPH VIEW (Mind Map, lazy-loaded) --- */}
			{/* Needs something to draw: either a focus document, or a scope the
			    builder can pick a center from. `graphScopeDirectory` may legitimately
			    be `''` (the project root), so it is compared against undefined
			    rather than tested for truthiness - `''` is falsy and the root
			    directory is a real scope. */}
			<LazyBoundary
				errorFallback={
					graphFocusFilePath ||
					(graphScopeFiles && graphScopeFiles.length > 0) ||
					graphScopeDirectory !== undefined
						? renderLazyModalErrorFallback(theme, 'Document Graph', () =>
								useFileExplorerStore.getState().closeGraphView()
							)
						: null
				}
			>
				{(graphFocusFilePath ||
					(graphScopeFiles && graphScopeFiles.length > 0) ||
					graphScopeDirectory !== undefined) && (
					<DocumentGraphView
						isOpen={isGraphViewOpen}
						onClose={() => {
							// Read the target BEFORE closing - closeGraphView clears it.
							const returnTo = useFileExplorerStore.getState().graphReturnTo;
							useFileExplorerStore.getState().closeGraphView();
							if (returnTo === 'memoryViewer') {
								// The viewer closed itself to hand the window over, so
								// closing the graph has to hand it back or the user lands
								// on an empty workspace.
								useModalStore.getState().openModal('memoryViewer');
								return;
							}
							// Return focus to file preview if it was open
							requestAnimationFrame(() => {
								mainPanelRef.current?.focusFilePreview();
							});
						}}
						// A graph that knows where it came from is one Escape from being
						// back there, so the "are you sure?" prompt is pure friction.
						confirmOnClose={documentGraphConfirmClose && !graphReturnTo}
						// Same component, different subject: a graph opened from the
						// Memory viewer is graphing memories, not project documents.
						title={graphReturnTo === 'memoryViewer' ? 'Memory Graph' : undefined}
						theme={theme}
						agentId={activeSession?.id}
						rootPath={graphRootPath || activeSession?.projectRoot || activeSession?.cwd || ''}
						onDocumentOpen={async (filePath) => {
							// Resolve against the SAME root the graph was built with. A scoped
							// graph can be rooted outside the project (memory lives under
							// ~/.claude), and rebuilding the project root here would open a
							// path that does not exist.
							const treeRoot =
								graphRootPath || activeSession?.projectRoot || activeSession?.cwd || '';
							const fullPath = `${treeRoot}/${filePath}`;
							const filename = filePath.split('/').pop() || filePath;
							try {
								// The gated remote id: a remote left on an agent with SSH switched off is
								// ignored, and an SSH agent with no remote resolved throws instead of
								// reading this machine's disk.
								const sshRemoteId = fileOpRemoteId(pathPickerRemoteId(activeSession));
								// Fetch content and stat in parallel for efficiency
								const [content, stat] = await Promise.all([
									window.maestro.fs.readFile(fullPath, sshRemoteId),
									window.maestro.fs.stat(fullPath, sshRemoteId).catch(() => null), // stat is optional
								]);
								if (content !== null) {
									const lastModified = stat?.modifiedAt
										? new Date(stat.modifiedAt).getTime()
										: undefined;
									onOpenFileTab({
										path: fullPath,
										name: filename,
										content,
										sshRemoteId,
										lastModified,
									});
								}
							} catch (error) {
								if (error instanceof UnresolvedRemoteError) {
									notifyToast({
										color: 'red',
										title: 'Could not open file',
										message: error.message,
									});
								}
								logger.error('[DocumentGraph] Failed to open file:', undefined, error);
							}
							useFileExplorerStore.getState().setIsGraphViewOpen(false);
						}}
						onExternalLinkOpen={(url) => {
							// Open external URL in default browser
							openUrl(url);
						}}
						focusFilePath={graphFocusFilePath ?? ''}
						scopeFiles={graphScopeFiles}
						scopeDirectory={graphScopeDirectory}
						defaultShowExternalLinks={documentGraphShowExternalLinks}
						onExternalLinksChange={onExternalLinksChange}
						defaultMaxNodes={documentGraphMaxNodes}
						defaultPreviewCharLimit={documentGraphPreviewCharLimit}
						onPreviewCharLimitChange={onPreviewCharLimitChange}
						defaultLayoutType={activeSession?.documentGraphLayout ?? documentGraphLayoutType}
						onLayoutTypeChange={(type) => {
							// Persist to the active session for per-agent recall
							if (activeSession) {
								const { sessions, setSessions } = useSessionStore.getState();
								setSessions(
									sessions.map((s) =>
										s.id === activeSession.id ? { ...s, documentGraphLayout: type } : s
									)
								);
							}
							// Also update the global default for new agents
							onLayoutTypeChange(type);
						}}
						sshRemoteId={pathPickerRemoteId(activeSession)}
					/>
				)}
			</LazyBoundary>

			{/* Delete Agent Confirmation Modal */}
			<LazyBoundary
				errorFallback={
					deleteAgentModalOpen && deleteAgentSession
						? renderLazyModalErrorFallback(theme, 'Delete Agent dialog', onCloseDeleteAgentModal)
						: null
				}
			>
				{deleteAgentModalOpen && deleteAgentSession && (
					<DeleteAgentConfirmModal
						theme={theme}
						agentName={deleteAgentSession.name}
						workingDirectory={deleteAgentSession.cwd}
						sessionId={deleteAgentSession.id}
						isWorktreeChild={Boolean(deleteAgentSession.parentSessionId)}
						onConfirm={() => onPerformDeleteSession(deleteAgentSession, false)}
						onConfirmAndErase={
							readLiftedTo(deleteAgentSession.liftedTo)
								? undefined
								: () => onPerformDeleteSession(deleteAgentSession, true)
						}
						onClose={onCloseDeleteAgentModal}
					/>
				)}
			</LazyBoundary>

			{/* --- SETTINGS MODAL (Lazy-loaded for performance) --- */}
			<LazyBoundary
				errorFallback={
					settingsModalOpen
						? renderLazyModalErrorFallback(theme, 'Settings', onCloseSettings)
						: null
				}
			>
				{settingsModalOpen && (
					<SettingsModal
						isOpen={settingsModalOpen}
						onClose={onCloseSettings}
						theme={theme}
						themes={mergedThemes}
						initialTab={settingsData?.tab}
						initialSelectedPromptId={settingsData?.promptId}
						initialSettingId={settingsData?.settingId}
						initialNavigationRequest={settingsData}
						hasNoAgents={hasNoAgents}
						onThemeImportError={(msg) => setFlashNotification(msg)}
						onThemeImportSuccess={(msg) => setFlashNotification(msg)}
					/>
				)}
			</LazyBoundary>

			{/* --- WIZARD RESUME MODAL (asks if user wants to resume incomplete wizard) --- */}
			<LazyBoundary
				errorFallback={
					wizardResumeModalOpen && wizardResumeState
						? renderLazyModalErrorFallback(theme, 'Wizard Resume dialog', onWizardResumeClose)
						: null
				}
			>
				{wizardResumeModalOpen && wizardResumeState && (
					<WizardResumeModal
						theme={theme}
						resumeState={wizardResumeState}
						onResume={onWizardResume}
						onStartFresh={onWizardStartFresh}
						onClose={onWizardResumeClose}
					/>
				)}
			</LazyBoundary>

			{/* --- MAESTRO WIZARD (onboarding wizard for new users) --- */}
			{/* PERF: Only mount wizard component when open to avoid running hooks/effects */}
			<LazyBoundary
				errorFallback={
					wizardIsOpen ? (retry) => <WizardLazyErrorFallback theme={theme} onRetry={retry} /> : null
				}
			>
				{wizardIsOpen && (
					<MaestroWizard
						theme={theme}
						onLaunchSession={onWizardLaunchSession}
						onWizardStart={recordWizardStart}
						onWizardResume={recordWizardResume}
						onWizardAbandon={recordWizardAbandon}
						onWizardComplete={recordWizardComplete}
					/>
				)}
			</LazyBoundary>

			{/* --- TOUR OVERLAY (onboarding tour for interface guidance) --- */}
			{/* PERF: Only mount tour component when open to avoid running hooks/effects */}
			<LazyBoundary
				errorFallback={
					tourOpen
						? renderLazyModalErrorFallback(theme, 'Tour Overlay', () => {
								useModalStore.getState().closeModal('tour');
								setTourCompleted(true);
							})
						: null
				}
			>
				{tourOpen && (
					<TourOverlay
						theme={theme}
						isOpen={tourOpen}
						fromWizard={tourFromWizard}
						shortcuts={{ ...shortcuts, ...tabShortcuts }}
						onClose={() => {
							useModalStore.getState().closeModal('tour');
							setTourCompleted(true);
						}}
						onTourStart={recordTourStart}
						onTourComplete={recordTourComplete}
						onTourSkip={recordTourSkip}
					/>
				)}
			</LazyBoundary>

			{/* Flash notifications now rendered globally via <CenterFlash /> in App.tsx */}
		</>
	);
}

export const AppStandaloneModals = memo(AppStandaloneModalsInner);
