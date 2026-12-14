import { NotificationCenterHost } from './NotificationCenter';
import { useSettingsStore } from '../stores/settingsStore';
import { lazy, memo, Suspense, useMemo } from 'react';
import {
	modalCloser,
	modalOpener,
	useModalStore,
	selectModalOpen,
	selectModalData,
} from '../stores/modalStore';
import { useFileExplorerStore } from '../stores/fileExplorerStore';
import { useTabStore } from '../stores/tabStore';
import { useMessageGistStore } from '../stores/messageGistStore';
import { useActiveSession } from '../hooks/session/useActiveSession';
import { useSessionStore } from '../stores/sessionStore';
import { filterLiveAgents } from '../../shared/agentVisibility';
import { readLiftedTo } from '../../shared/maestro-lib/agents/lift-pointer';
import { notifyToast } from '../stores/notificationStore';
import { safeClipboardWrite } from '../utils/clipboard';
import { THEMES } from '../constants/themes';
import { usePluginContributions } from '../hooks/usePluginContributions';
import { mergePluginThemes } from '../utils/pluginThemes';
const DebugPackageModal = lazy(() =>
	import('./DebugPackageModal').then((m) => ({ default: m.DebugPackageModal }))
);
const DebugApplicationStatsModal = lazy(() =>
	import('./DebugApplicationStatsModal').then((m) => ({ default: m.DebugApplicationStatsModal }))
);
const DebugAgentProbeModal = lazy(() =>
	import('./DebugAgentProbeModal').then((m) => ({ default: m.DebugAgentProbeModal }))
);
import { WidgetGallery } from './widgets/WidgetGallery';
const ProfilingCaptureModal = lazy(() =>
	import('./ProfilingCaptureModal').then((m) => ({ default: m.ProfilingCaptureModal }))
);
import { useProfilingAutoStop } from '../hooks/ui/useProfilingAutoStop';
const WindowsWarningModal = lazy(() =>
	import('./WindowsWarningModal').then((m) => ({ default: m.WindowsWarningModal }))
);
import { OnboardingSeriesHost } from './OnboardingSeriesHost';
import { AppOverlays } from './AppOverlays';
import { GitPillModals } from './GitPillModals';
import { fileOpRemoteId, pathPickerRemoteId, UnresolvedRemoteError } from '../services/pathPicker';
const PlaygroundPanel = lazy(() =>
	import('./PlaygroundPanel').then((m) => ({ default: m.PlaygroundPanel }))
);
const GistPublishModal = lazy(() =>
	import('./GistPublishModal').then((m) => ({ default: m.GistPublishModal }))
);
import type { GistInfo } from './GistPublishModal';
import { DeleteAgentConfirmModal } from './DeleteAgentConfirmModal';
import { ImageAnnotator } from './ImageAnnotator/ImageAnnotator';
const MaestroWizard = lazy(() => import('./Wizard').then((m) => ({ default: m.MaestroWizard })));
const WizardResumeModal = lazy(() =>
	import('./Wizard').then((m) => ({ default: m.WizardResumeModal }))
);
const TourOverlay = lazy(() => import('./Wizard/tour').then((m) => ({ default: m.TourOverlay })));
const AutoRunProgrammeModal = lazy(() =>
	import('./AutoRunProgramme').then((m) => ({ default: m.AutoRunProgrammeModal }))
);
import type { SymphonyContributionData } from './SymphonyModal';
import type { MindMapLayoutType } from './DocumentGraph/mindMapLayouts';
import { HostFolderPicker } from './HostFolderPicker';
import { AgentBundleModals } from './Bundles/AgentBundleModals';
import type { UnifiedHistoryTabProps } from './DirectorNotes/UnifiedHistoryTab';
import { MoveToHostModalHost } from './MoveToHostModal';
import { AddHostedAgentModalHost } from './AddHostedAgentModal';
import { LinkStationModalHost } from './LinkStationModal';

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
const DidYouKnowModal = lazy(() =>
	import('./DidYouKnow').then((m) => ({ default: m.DidYouKnowModal }))
);
const SettingsModal = lazy(() =>
	import('./Settings/SettingsModal').then((m) => ({ default: m.SettingsModal }))
);
const MarketplaceModal = lazy(() =>
	import('./MarketplaceModal').then((m) => ({ default: m.MarketplaceModal }))
);
const SymphonyModal = lazy(() =>
	import('./SymphonyModal').then((m) => ({ default: m.SymphonyModal }))
);
const DocumentGraphView = lazy(() =>
	import('./DocumentGraph/DocumentGraphView').then((m) => ({
		default: m.DocumentGraphView,
	}))
);
const DirectorNotesModal = lazy(() =>
	import('./DirectorNotes').then((m) => ({ default: m.DirectorNotesModal }))
);
const CueModal = lazy(() => import('./CueModal').then((m) => ({ default: m.CueModal })));
const CueYamlEditor = lazy(() =>
	import('./CueYamlEditor').then((m) => ({ default: m.CueYamlEditor }))
);
const PianolaModal = lazy(() =>
	import('./PianolaModal').then((m) => ({ default: m.PianolaModal }))
);
const ComputerHistoryViewer = lazy(() =>
	import('./ComputerHistory').then((m) => ({ default: m.ComputerHistoryViewer }))
);

/**
 * Props for the AppStandaloneModals component.
 *
 * Standalone modals self-source open/close state from modalStore, sessionStore,
 * fileExplorerStore, and tabStore. These props cover handlers and computed values
 * that originate in App.tsx hook calls.
 */
export interface AppStandaloneModalsProps {
	theme: Theme;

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
	const playgroundOpen = useModalStore(selectModalOpen('playground'));
	const marketplaceModalOpen = useModalStore(selectModalOpen('marketplace'));
	const symphonyModalOpen = useModalStore(selectModalOpen('symphony'));
	const directorNotesOpen = useModalStore(selectModalOpen('directorNotes'));
	const cueModalOpen = useModalStore(selectModalOpen('cueModal'));
	const pianolaModalOpen = useModalStore(selectModalOpen('pianolaModal'));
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
	const autoRunProgramme = useModalStore(selectModalData('autoRunProgramme'))?.programme;
	const autoRunProgrammeOpen = useModalStore(selectModalOpen('autoRunProgramme'));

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
			<HostFolderPicker theme={theme} />
			<AgentBundleModals theme={theme} />
			<MoveToHostModalHost theme={theme} />
			<AddHostedAgentModalHost theme={theme} />
			<LinkStationModalHost theme={theme} />
			{notificationCenterEnabled && <NotificationCenterHost theme={theme} />}
			{/* --- DEBUG PACKAGE MODAL --- */}
			{debugPackageModalOpen && (
				<Suspense fallback={null}>
					<DebugPackageModal
						theme={theme}
						isOpen={debugPackageModalOpen}
						onClose={onCloseDebugPackage}
					/>
				</Suspense>
			)}

			{/* --- WINDOWS WARNING MODAL --- */}
			{windowsWarningModalOpen && (
				<Suspense fallback={null}>
					<WindowsWarningModal
						theme={theme}
						isOpen={windowsWarningModalOpen}
						onClose={modalCloser('windowsWarning')}
						onSuppressFuture={setSuppressWindowsWarning}
						onOpenDebugPackage={modalOpener('debugPackage')}
						useBetaChannel={enableBetaUpdates}
						onSetUseBetaChannel={setEnableBetaUpdates}
					/>
				</Suspense>
			)}

			{/* --- DID YOU KNOW --- */}
			{didYouKnowOpen && (
				<Suspense fallback={null}>
					<DidYouKnowModal
						theme={theme}
						isOpen={didYouKnowOpen}
						startTipId={didYouKnowData?.startTipId}
						onClose={modalCloser('didYouKnow')}
					/>
				</Suspense>
			)}

			{/* --- AUTO RUN PROGRAMME (opened on request only) --- */}
			{autoRunProgrammeOpen && autoRunProgramme && (
				<Suspense fallback={null}>
					<AutoRunProgrammeModal
						theme={theme}
						programme={autoRunProgramme}
						onClose={modalCloser('autoRunProgramme')}
					/>
				</Suspense>
			)}

			{/* --- FIRST-RUN SERIES: typography -> theme -> updates -> agent powers ---
			    One step on screen at a time; see OnboardingSeriesHost. */}
			<OnboardingSeriesHost
				theme={theme}
				themes={mergedThemes}
				isReturningUser={hasAnySession}
				onOpenSettings={(tab) => useModalStore.getState().openModal('settings', { tab })}
				hasActiveAgent={Boolean(activeSession)}
			/>

			{/* --- CELEBRATION OVERLAYS --- */}
			<AppOverlays
				theme={theme}
				cumulativeTimeMs={autoRunStats.cumulativeTimeMs}
				onCloseStandingOvation={onStandingOvationClose}
				onOpenLeaderboardRegistration={onOpenLeaderboardRegistration}
				isLeaderboardRegistered={isLeaderboardRegistered}
				onCloseFirstRun={onFirstRunCelebrationClose}
				onCloseKeyboardMastery={onKeyboardMasteryCelebrationClose}
			/>

			{/* --- DEVELOPER PLAYGROUND --- */}
			{playgroundOpen && (
				<Suspense fallback={null}>
					<PlaygroundPanel
						theme={theme}
						themeMode={theme.mode}
						onClose={modalCloser('playground')}
					/>
				</Suspense>
			)}

			{/* --- GIT PILL: STREAMING PULL/PUSH CONSOLE + BRANCH SWITCHER --- */}
			<GitPillModals theme={theme} />

			{/* --- DEBUG: VIEW APPLICATION STATS --- */}
			{debugApplicationStatsOpen && (
				<Suspense fallback={null}>
					<DebugApplicationStatsModal
						theme={theme}
						onClose={modalCloser('debugApplicationStats')}
					/>
				</Suspense>
			)}

			{/* --- DEBUG: RE-PROBE AGENTS --- */}
			{debugAgentProbeOpen && (
				<Suspense fallback={null}>
					<DebugAgentProbeModal theme={theme} onClose={modalCloser('debugAgentProbe')} />
				</Suspense>
			)}

			{/* --- DEBUG: WIDGET GALLERY (self-subscribes to the widgetGallery modal) --- */}
			<WidgetGallery theme={theme} />

			{/* --- PERFORMANCE PROFILING: STOP + BUNDLE PROGRESS --- */}
			{profilingCaptureOpen && (
				<Suspense fallback={null}>
					<ProfilingCaptureModal theme={theme} onClose={modalCloser('profilingCapture')} />
				</Suspense>
			)}

			{/* --- MARKETPLACE MODAL (lazy-loaded) --- */}
			{activeSession && activeSession.autoRunFolderPath && marketplaceModalOpen && (
				<Suspense fallback={null}>
					<MarketplaceModal
						theme={theme}
						isOpen={marketplaceModalOpen}
						onClose={modalCloser('marketplace')}
						autoRunFolderPath={activeSession.autoRunFolderPath}
						sessionId={activeSession.id}
						sshRemoteId={pathPickerRemoteId(activeSession)}
						onImportComplete={onMarketplaceImportComplete}
					/>
				</Suspense>
			)}

			{/* --- SYMPHONY MODAL (lazy-loaded) --- */}
			{encoreFeatures.symphony && symphonyModalOpen && (
				<Suspense fallback={null}>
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
				</Suspense>
			)}

			{/* --- IMAGE ANNOTATOR MODAL --- */}
			{/* Self-sources isOpen / imageDataUrl / onSave from useImageAnnotatorStore.
			    Returns null when closed; stays mounted so the modal-layer registration
			    is stable across open/close cycles. */}
			<ImageAnnotator theme={theme} />

			{/* --- DIRECTOR'S NOTES MODAL (lazy-loaded, Encore Feature) --- */}
			{encoreFeatures.directorNotes && directorNotesOpen && (
				<Suspense fallback={null}>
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
				</Suspense>
			)}

			{/* --- MAESTRO CUE MODAL (lazy-loaded, Encore Feature) --- */}
			{encoreFeatures.maestroCue && cueModalOpen && (
				<Suspense fallback={null}>
					<CueModal
						theme={theme}
						onClose={modalCloser('cueModal')}
						cueShortcutKeys={shortcuts.openCue?.keys}
					/>
				</Suspense>
			)}

			{/* --- PIANOLA MODAL (lazy-loaded, Encore Feature) --- */}
			{encoreFeatures.pianola && pianolaModalOpen && (
				<Suspense fallback={null}>
					<PianolaModal theme={theme} onClose={modalCloser('pianolaModal')} />
				</Suspense>
			)}

			{/* --- COMPUTER HISTORY VIEWER (lazy-loaded, Encore Feature, desktop only) --- */}
			{canOpenComputerHistory(encoreFeatures) && computerHistoryOpen && (
				<Suspense fallback={null}>
					<ComputerHistoryViewer theme={theme} onClose={modalCloser('computerHistory')} />
				</Suspense>
			)}

			{/* --- MAESTRO CUE YAML EDITOR (standalone, lazy-loaded) --- */}
			{encoreFeatures.maestroCue &&
				cueYamlEditorOpen &&
				cueYamlEditorData?.sessionId &&
				cueYamlEditorData?.projectRoot && (
					<Suspense fallback={null}>
						<CueYamlEditor
							key={cueYamlEditorData.sessionId}
							isOpen={true}
							onClose={modalCloser('cueYamlEditor')}
							projectRoot={cueYamlEditorData.projectRoot}
							sessionId={cueYamlEditorData.sessionId}
							theme={theme}
						/>
					</Suspense>
				)}

			{/* --- GIST PUBLISH MODAL --- */}
			{/* Supports both file preview tabs and tab context gist publishing */}
			{gistPublishModalOpen && (activeFileTab || tabGistContent) && (
				<Suspense fallback={null}>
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
				</Suspense>
			)}

			{/* --- DOCUMENT GRAPH VIEW (Mind Map, lazy-loaded) --- */}
			{/* Needs something to draw: either a focus document, or a scope the
			    builder can pick a center from. `graphScopeDirectory` may legitimately
			    be `''` (the project root), so it is compared against undefined
			    rather than tested for truthiness - `''` is falsy and the root
			    directory is a real scope. */}
			{(graphFocusFilePath ||
				(graphScopeFiles && graphScopeFiles.length > 0) ||
				graphScopeDirectory !== undefined) && (
				<Suspense fallback={null}>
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
				</Suspense>
			)}

			{/* Delete Agent Confirmation Modal */}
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

			{/* --- SETTINGS MODAL (Lazy-loaded for performance) --- */}
			{settingsModalOpen && (
				<Suspense fallback={null}>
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
				</Suspense>
			)}

			{/* --- WIZARD RESUME MODAL (asks if user wants to resume incomplete wizard) --- */}
			{wizardResumeModalOpen && wizardResumeState && (
				<Suspense fallback={null}>
					<WizardResumeModal
						theme={theme}
						resumeState={wizardResumeState}
						onResume={onWizardResume}
						onStartFresh={onWizardStartFresh}
						onClose={onWizardResumeClose}
					/>
				</Suspense>
			)}

			{/* --- MAESTRO WIZARD (onboarding wizard for new users) --- */}
			{/* PERF: Only mount wizard component when open to avoid running hooks/effects */}
			{wizardIsOpen && (
				<Suspense fallback={null}>
					<MaestroWizard
						theme={theme}
						onLaunchSession={onWizardLaunchSession}
						onWizardStart={recordWizardStart}
						onWizardResume={recordWizardResume}
						onWizardAbandon={recordWizardAbandon}
						onWizardComplete={recordWizardComplete}
					/>
				</Suspense>
			)}

			{/* --- TOUR OVERLAY (onboarding tour for interface guidance) --- */}
			{/* PERF: Only mount tour component when open to avoid running hooks/effects */}
			{tourOpen && (
				<Suspense fallback={null}>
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
				</Suspense>
			)}

			{/* Flash notifications now rendered globally via <CenterFlash /> in App.tsx */}
		</>
	);
}

export const AppStandaloneModals = memo(AppStandaloneModalsInner);
