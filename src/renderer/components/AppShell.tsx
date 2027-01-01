/**
 * AppShell - spatial layout for MaestroConsoleInner.
 *
 * Owns the shell chrome (title bar, sidebars, center workspace, overlays).
 * Modal wiring and complex view assembly (AppModals, group chat, log viewer)
 * stay in App.tsx and are passed in as slots.
 */

import React, { useEffect, useState, type ComponentProps, type ReactNode } from 'react';
import { WifiOff, RefreshCw } from 'lucide-react';
import { createRetryableLazy, LazyBoundary } from './LazyBoundary';
import { Spinner } from './ui/Spinner';
import { HeaderNavControls } from './ui/HeaderNavControls';
import { isWebDesktop } from '../utils/runtimeContext';
import { WEB_BRIDGE_STATE_EVENT } from '../../shared/bridgeError';
import { shouldShowAppTitleStrip } from '../utils/appTitleStrip';
import { SessionList } from './SessionList';
import { RightPanel, type RightPanelHandle } from './RightPanel';
import { MainPanel, type MainPanelHandle } from './MainPanel';
import { EmptyStateView } from './EmptyStateView';
import { AgentsLoadingView } from './AgentsLoadingView';
import { SidePanelErrorBoundary } from './SidePanelErrorBoundary';
import { usePhoneLayout } from '../hooks/ui/useViewportBreakpoint';
import { PluginPanelSlot } from './plugins/PluginPanelSlot';
import { ToastContainer } from './Toast';
import { CenterFlash } from './CenterFlash';
import { ImageContextMenuHost } from './ImageContextMenuHost';
import { SecretScreenConfirmHost } from './SecretScreenConfirmHost';
import { CloudScreeningConsentHost } from './SketchBook/CloudScreeningConsentHost';
import { DictationHost } from './DictationHost';
import { MediaPlaybackHost } from './MediaPlayback';
import { ThroughputGaugeHost } from './ThroughputGauge';
import { PermissionPrompt } from './PermissionPrompt';
import { HarnessInteractionPrompt } from './HarnessInteractionPrompt';
import { StatsIndexingHost } from './StatsIndexing/StatsIndexingHost';
import { AgentModalHost } from './AgentModal/AgentModalHost';
import { CurtainsHost } from './Curtains/CurtainsHost';
import { useHostedAgentSettingsStore } from '../stores/hostedAgentSettingsStore';
import { useZoomViewerStore } from './ZoomViewer/zoomViewerStore';
import { usePathPickerStore } from '../services/pathPicker';
import { useSettingsStore } from '../stores/settingsStore';
import { useThoughtStreamStore } from '../stores/thoughtStreamStore';
import { useContextTimelineStore } from '../stores/contextTimelineStore';
const FederationSettingsConflictsModal = createRetryableLazy(async () => ({
	default: (await import('./HostedAgentSettings')).FederationSettingsConflictsModal,
}));
const ZoomViewerHost = createRetryableLazy(async () => ({
	default: (await import('./ZoomViewer/ZoomViewerOverlay')).ZoomViewerHost,
}));
const PathPickerHost = createRetryableLazy(async () => ({
	default: (await import('./PathPicker/PathPickerModal')).PathPickerHost,
}));
const DataviewBackgroundHost = createRetryableLazy(async () => ({
	default: (await import('./Markdown/components/DataviewBackgroundHost')).DataviewBackgroundHost,
}));
const ThoughtStreamPanel = createRetryableLazy(async () => ({
	default: (await import('./ThoughtStreamPanel')).ThoughtStreamPanel,
}));
const ContextTimelinePanel = createRetryableLazy(async () => ({
	default: (await import('./ContextTimelinePanel')).ContextTimelinePanel,
}));
const CadenzaLayer = createRetryableLazy(async () => ({
	default: (await import('./Cadenza')).CadenzaLayer,
}));
const ConcertoStageModal = createRetryableLazy(async () => ({
	default: (await import('./Concerto/ConcertoStageModal')).ConcertoStageModal,
}));
import { VoiceCaptions, VoiceHud } from './ACappella';
import { useCadenzaStore } from '../stores/cadenzaStore';
import { useMovementStore } from '../stores/movementStore';
import { selectModalOpen, useModalStore } from '../stores/modalStore';
import { selectActiveSession, useSessionStore } from '../stores/sessionStore';
import type { Group, GroupChat, Theme } from '../types';
import type { DrawerSwipeHandlers } from '../hooks/ui/useDrawerSwipes';

function renderLazyOverlayErrorFallback(theme: Theme, label: string, onDismiss?: () => void) {
	return (retry: () => void) => (
		<div
			role="dialog"
			aria-label={`Failed to load ${label}`}
			className="fixed inset-0 z-[150] flex items-center justify-center bg-black/50 p-4"
			onClick={
				onDismiss
					? () => {
							retry();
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
						onClick={retry}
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
								retry();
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

type SessionListProps = ComponentProps<typeof SessionList>;
type MainPanelProps = ComponentProps<typeof MainPanel>;
type RightPanelProps = ComponentProps<typeof RightPanel>;
type EmptyStateViewProps = ComponentProps<typeof EmptyStateView>;

export interface AppShellProps {
	theme: Theme;
	keyboardShellOffset: number;
	isMobileLandscape: boolean;
	useNativeTitleBar: boolean;
	isMdDownViewport: boolean;
	concertoEnabled: boolean;
	aCappellaEnabled: boolean;

	activeGroupChatId: string | null;
	groupChats: GroupChat[];
	groups: Group[];

	modals: ReactNode;
	standaloneModals: ReactNode;
	logViewerOpen: boolean;
	logViewer: ReactNode | null;
	groupChatView: ReactNode | null;

	hasSessions: boolean;
	sessionsLoaded: boolean;
	emptyStateProps: Omit<EmptyStateViewProps, 'theme'>;

	sessionListProps: SessionListProps;
	mainPanelRef: React.RefObject<MainPanelHandle>;
	mainPanelProps: MainPanelProps;
	rightPanelRef: React.RefObject<RightPanelHandle>;
	rightPanelProps: RightPanelProps;

	isNarrowViewport: boolean;
	leftSidebarOpen: boolean;
	rightPanelOpen: boolean;
	onCloseDrawers: () => void;
	/**
	 * Touch handlers that open and close the side panels (useDrawerSwipes). Each
	 * set is already gated and empty when its gesture is off, so the shell only
	 * spreads them: `edge` on the root, one on each panel, one on the backdrop.
	 */
	drawerSwipes: DrawerSwipeHandlers;

	onToastSessionClick: (sessionId: string, tabId?: string) => void;
}

export function AppShell({
	theme,
	keyboardShellOffset,
	isMobileLandscape,
	useNativeTitleBar,
	isMdDownViewport,
	concertoEnabled,
	aCappellaEnabled,
	activeGroupChatId,
	groupChats,
	groups,
	modals,
	standaloneModals,
	logViewerOpen,
	logViewer,
	groupChatView,
	hasSessions,
	sessionsLoaded,
	emptyStateProps,
	sessionListProps,
	mainPanelRef,
	mainPanelProps,
	rightPanelRef,
	rightPanelProps,
	isNarrowViewport,
	leftSidebarOpen,
	rightPanelOpen,
	onCloseDrawers,
	drawerSwipes,
	onToastSessionClick,
}: AppShellProps) {
	// PERF: Title chrome self-sources a narrow slice so App does not pass
	// activeSession into the shell (busy/log flushes stay off this paint path when
	// App's chrome equality ignores state).
	const titleGroupId = useSessionStore((s) => selectActiveSession(s)?.groupId);
	const titleSessionName = useSessionStore((s) => selectActiveSession(s)?.name);
	const sessionsReadOk = useSessionStore((s) => s.sessionsReadOk);
	const titleTabLabel = useSessionStore((s) => {
		const sess = selectActiveSession(s);
		if (!sess) return null;
		const activeTab = sess.aiTabs?.find((t) => t.id === sess.activeTabId);
		if (!activeTab) return null;
		return (
			activeTab.name ||
			(activeTab.agentSessionId ? activeTab.agentSessionId.split('-')[0].toUpperCase() : null)
		);
	});
	const hasTitleSession = useSessionStore((s) => !!selectActiveSession(s));
	const federationConflictsOpen = useHostedAgentSettingsStore((s) => s.conflictsOpen);
	const zoomViewerOpen = useZoomViewerStore((s) => s.request !== null);
	const pathPickerOpen = usePathPickerStore((s) => s.request !== null);
	const thoughtStreamOpen = useThoughtStreamStore((s) => s.panelSessionId !== null);
	// Latch true on first open so ThoughtStreamPanel stays mounted across close
	// transitions and its close/draft-parking effect still runs.
	const [hasOpenedThoughtStream, setHasOpenedThoughtStream] = useState(thoughtStreamOpen);
	useEffect(() => {
		if (thoughtStreamOpen) {
			setHasOpenedThoughtStream(true);
		}
	}, [thoughtStreamOpen]);
	const shouldMountThoughtStream = hasOpenedThoughtStream || thoughtStreamOpen;
	// The browser build never runs a DataviewJS guest, and the CLI's refresh asks the desktop window.
	const dataviewOn = useSettingsStore((s) => s.encoreFeatures.dataview === true) && !isWebDesktop();
	const contextTimelineOpen = useContextTimelineStore((s) => s.panelSessionId !== null);
	const hasActiveCadenzas = useCadenzaStore((s) => s.cadenzas.length > 0 && !s.hidden);
	const concertoStageOpen = useModalStore(selectModalOpen('concertoStage'));
	// Unmounting the Concerto surfaces only hides them; their Zustand stores live
	// outside React. Clear both stores when the feature is disabled so stale views
	// do not return if the user enables it again later.
	useEffect(() => {
		if (concertoEnabled) return;
		useCadenzaStore.getState().clearCadenzas();
		useMovementStore.getState().clearItems();
	}, [concertoEnabled]);

	const isPhone = usePhoneLayout();
	const [bridgeState, setBridgeState] = useState<string>(() =>
		isWebDesktop()
			? ((window as unknown as { __MAESTRO_BRIDGE_STATE__?: string }).__MAESTRO_BRIDGE_STATE__ ??
				'connected')
			: 'connected'
	);

	// Publish virtual keyboard state onto <html> so portaled modals, bottom sheets,
	// and fixed mobile drawers drop bottom safe-area insets and clamp to visual viewport.
	useEffect(() => {
		const root = document.documentElement;
		root.style.setProperty('--keyboard-offset', `${keyboardShellOffset}px`);
		if (keyboardShellOffset > 0) {
			root.setAttribute('data-keyboard-open', 'true');
		} else {
			root.removeAttribute('data-keyboard-open');
		}
		return () => {
			root.removeAttribute('data-keyboard-open');
			root.style.removeProperty('--keyboard-offset');
		};
	}, [keyboardShellOffset]);

	// Surface visible connection status banner on web-desktop whenever offline/reconnecting.
	useEffect(() => {
		if (!isWebDesktop()) return;
		const syncCurrentState = () => {
			const current = (window as unknown as { __MAESTRO_BRIDGE_STATE__?: string })
				.__MAESTRO_BRIDGE_STATE__;
			if (typeof current === 'string') setBridgeState(current);
		};
		const onState = (e: Event) => {
			const detail = (e as CustomEvent<string | { state?: string }>).detail;
			const next = typeof detail === 'string' ? detail : detail?.state;
			if (typeof next === 'string') setBridgeState(next);
			else syncCurrentState();
		};
		syncCurrentState();
		window.addEventListener(WEB_BRIDGE_STATE_EVENT, onState);
		return () => window.removeEventListener(WEB_BRIDGE_STATE_EVENT, onState);
	}, []);
	const showTitleBar = shouldShowAppTitleStrip({
		isMobileLandscape,
		useNativeTitleBar,
	});

	return (
		<div
			// `font-mono` is deliberately absent. It resolves to the CODE face now
			// (see tailwind.config.mjs), which is not what the shell wants, and it
			// was already dead here - the inline fontFamily below has always won.
			className={`flex maestro-app-shell w-full overflow-hidden transition-colors duration-300 ${
				showTitleBar ? 'pt-9' : 'pt-0'
			}`}
			data-keyboard-open={keyboardShellOffset > 0 ? 'true' : undefined}
			style={
				{
					backgroundColor: theme.colors.bgMain,
					color: theme.colors.textMain,
					// Read from the published variables rather than re-deriving from
					// props, so the shell and every portal outside it resolve the
					// same value. The literals are the first-paint fallback.
					fontFamily: 'var(--maestro-font-interface, ui-monospace, Menlo, monospace)',
					fontSize: 'var(--maestro-size-interface, 14px)',
					'--keyboard-offset': `${keyboardShellOffset}px`,
					// The side drawers are fixed to the window, outside this padding.
					// In rem like the strip's own `h-9`, so they meet at any font size.
					'--title-strip-height': showTitleBar ? '2.25rem' : '0px',
				} as React.CSSProperties
			}
			// Panel-opening edge swipes. Empty unless a panel may open.
			{...drawerSwipes.edge}
		>
			{isWebDesktop() && (bridgeState === 'reconnecting' || bridgeState === 'disconnected') && (
				<div
					role="status"
					aria-live="polite"
					data-testid="web-bridge-connection-banner"
					className="fixed left-1/2 -translate-x-1/2 z-[180] flex items-center gap-2 px-3 py-1.5 rounded-full text-xs font-medium shadow-lg border"
					style={{
						top: 'calc(var(--maestro-top-inset, 0px) + 8px)',
						backgroundColor: theme.colors.bgSidebar,
						borderColor: bridgeState === 'disconnected' ? theme.colors.error : theme.colors.warning,
						color: bridgeState === 'disconnected' ? theme.colors.error : theme.colors.warning,
					}}
				>
					{bridgeState === 'reconnecting' ? (
						<Spinner size={14} icon={RefreshCw} decorative />
					) : (
						<WifiOff className="w-3.5 h-3.5 shrink-0" />
					)}
					<span className="whitespace-nowrap">
						{bridgeState === 'reconnecting'
							? 'Reconnecting to Maestro host...'
							: 'Disconnected from host'}
					</span>
					{bridgeState === 'disconnected' && (
						<button
							type="button"
							onClick={() => window.location.reload()}
							className="ml-1 px-2 py-0.5 rounded text-2xs font-semibold border"
							style={{
								borderColor: theme.colors.error,
								color: theme.colors.error,
							}}
						>
							Retry
						</button>
					)}
				</div>
			)}

			{showTitleBar && (
				<div
					className="fixed top-0 left-0 right-0 h-9 border-b flex items-center justify-center px-3 z-30"
					style={
						{
							WebkitAppRegion: 'drag',
							borderColor: theme.colors.border,
							backgroundColor: theme.colors.bgSidebar,
							backgroundImage:
								theme.mode === 'light'
									? undefined
									: 'linear-gradient(180deg, rgba(139, 92, 246, 0.09) 0%, rgba(139, 92, 246, 0.03) 100%)',
						} as React.CSSProperties
					}
				>
					<div
						className="absolute left-0 inset-y-0 flex items-center"
						style={{
							paddingLeft:
								typeof navigator !== 'undefined' && /Mac/i.test(navigator.platform)
									? '78px'
									: '8px',
						}}
					>
						<HeaderNavControls
							theme={theme}
							showSidebarToggle
							disableSidebarCollapse={!hasSessions}
						/>
					</div>
					{activeGroupChatId ? (
						<span
							className="text-xs font-medium select-none truncate max-w-[45%]"
							style={{ color: theme.colors.textDim }}
						>
							Maestro Group Chat:{' '}
							{groupChats.find((c) => c.id === activeGroupChatId)?.name || 'Unknown'}
						</span>
					) : (
						hasTitleSession &&
						titleSessionName && (
							<span
								className="text-xs font-medium select-none truncate max-w-[45%]"
								style={{ color: theme.colors.textDim }}
							>
								{(() => {
									const parts: string[] = [];
									const group = groups.find((g) => g.id === titleGroupId);
									if (group) {
										parts.push(`${group.emoji} ${group.name}`);
									}
									parts.push(titleSessionName);
									if (titleTabLabel) {
										parts.push(titleTabLabel);
									}
									return parts.join(' | ');
								})()}
							</span>
						)
					)}
				</div>
			)}

			{modals}
			{standaloneModals}

			{!hasSessions && (!sessionsLoaded || !sessionsReadOk) && !isMobileLandscape ? (
				<AgentsLoadingView theme={theme} readFailed={sessionsLoaded && !sessionsReadOk} />
			) : null}

			{!hasSessions && sessionsLoaded && sessionsReadOk && !isMobileLandscape ? (
				<EmptyStateView theme={theme} {...emptyStateProps} />
			) : null}

			{/* Each panel carries its own close swipe, at every width. On a phone the
			    drawers cover the whole screen, backdrop included, so the backdrop
			    alone could not close them; as columns on a tablet there is no
			    backdrop at all. A `display: contents` wrapper adds no box, but React
			    events from inside the panel still bubble through it. The gesture
			    only acts on a HORIZONTAL swipe that nothing under the finger would
			    scroll, so vertical scrolling inside a panel is untouched. It sits
			    outside the error boundary, so a panel that failed can still be closed. */}
			{!isMobileLandscape && hasSessions && (
				<div className="contents" data-testid="left-drawer-swipe-host" {...drawerSwipes.leftPanel}>
					<SidePanelErrorBoundary side="left">
						<SessionList {...sessionListProps} />
					</SidePanelErrorBoundary>
				</div>
			)}

			<PluginPanelSlot
				theme={theme}
				placement="left"
				className="flex flex-col shrink-0 overflow-hidden border-r w-[320px]"
			/>

			{/*
			  The right panel is a DRAWER only outside a group chat. Inside one on
			  a phone it is a full-screen view (`fixed inset-0 z-30`, see
			  GroupChatRightPanel), and this backdrop is z-40, so it painted ON TOP
			  of that panel: the whole panel looked dimmed out, and every tap meant
			  for its Participants / History tabs hit the backdrop instead, which
			  made the tabs unswitchable. The left sidebar is still a genuine
			  drawer in a group chat, so opening THAT still earns a backdrop.
			*/}
			{hasSessions &&
				(((isNarrowViewport || isPhone) && leftSidebarOpen) ||
					(isMdDownViewport && rightPanelOpen && !activeGroupChatId)) && (
					<div
						className="maestro-mobile-backdrop"
						onClick={onCloseDrawers}
						{...drawerSwipes.backdrop}
						aria-hidden
					/>
				)}

			{logViewer}

			{groupChatView}

			{hasSessions && !activeGroupChatId && !logViewerOpen && (
				<MainPanel ref={mainPanelRef} {...mainPanelProps} />
			)}

			{/* Federation: settings of hosted agents. */}
			<LazyBoundary
				errorFallback={
					federationConflictsOpen
						? renderLazyOverlayErrorFallback(theme, 'Federation Settings Conflicts', () =>
								useHostedAgentSettingsStore.getState().setConflictsOpen(false)
							)
						: null
				}
			>
				{federationConflictsOpen && <FederationSettingsConflictsModal theme={theme} />}
			</LazyBoundary>

			<PluginPanelSlot
				theme={theme}
				placement="main"
				className="flex flex-col flex-1 min-w-0 overflow-hidden"
			/>

			{!isMobileLandscape && hasSessions && !activeGroupChatId && !logViewerOpen && (
				<div
					className="contents"
					data-testid="right-drawer-swipe-host"
					{...drawerSwipes.rightPanel}
				>
					<SidePanelErrorBoundary side="right">
						<RightPanel ref={rightPanelRef} {...rightPanelProps} />
					</SidePanelErrorBoundary>
				</div>
			)}

			<PluginPanelSlot theme={theme} placement="right" />

			<ToastContainer theme={theme} onSessionClick={onToastSessionClick} />
			<CenterFlash theme={theme} />
			{/* --- IMAGE CONTEXT MENU (single, app-wide) ---
			    One delegated listener gives every image and diagram on screen a
			    right-click Copy / Save. Surfaces wire up nothing. See
			    ImageContextMenuHost. */}
			<ImageContextMenuHost theme={theme} />
			{/* --- SECRET SCREEN CONFIRM (single, app-wide) ---
			    "Publish anyway?" for a gist, feedback, or support package the
			    main-process secret screen refused. Opened only through
			    withSecretScreenConfirm(). */}
			<SecretScreenConfirmHost theme={theme} />
			{/* --- SKETCH BOOK CLOUD SCREENING CONFIRM (single, app-wide; Encore Feature) ---
			    Asks before a shared sketch's guest text goes to a cloud screening
			    engine. Listens to nothing while Sketch Book is off. See
			    CloudScreeningConsentHost. */}
			<CloudScreeningConsentHost theme={theme} />
			{/* --- DICTATION (single, app-wide) ---
			    Mirrors the dictation task's readiness for every DictationButton,
			    classifies the `dictate` shortcut's press, and draws the pill that
			    says a microphone is recording. See DictationHost. */}
			<DictationHost theme={theme} />
			{/* --- ZOOM VIEWER (single, app-wide) ---
			    Full-screen pan/zoom for any diagram or image. Opened by expand
			    buttons and the image right-click menu via openZoomViewer(). */}
			<LazyBoundary
				errorFallback={
					zoomViewerOpen
						? renderLazyOverlayErrorFallback(theme, 'Zoom Viewer', () =>
								useZoomViewerStore.getState().close()
							)
						: null
				}
			>
				{zoomViewerOpen && <ZoomViewerHost theme={theme} />}
			</LazyBoundary>
			{/* --- PATH PICKER (single, app-wide) ---
			    Browse for a folder or file on an agent's remote. Opened by
			    pickDirectory() / pickFile() in services/pathPicker.ts. */}
			<LazyBoundary
				errorFallback={
					pathPickerOpen
						? renderLazyOverlayErrorFallback(theme, 'Path Picker', () =>
								usePathPickerStore.getState().settle(null)
							)
						: null
				}
			>
				{pathPickerOpen && <PathPickerHost theme={theme} />}
			</LazyBoundary>
			{/* --- DATAVIEW BACKGROUND HOST (single, app-wide; Encore Feature, desktop) ---
				    Finishes a note's DataviewJS blocks after the note leaves the screen.
				    See DataviewBackgroundHost. */}
			<LazyBoundary errorFallback={null}>
				{dataviewOn && <DataviewBackgroundHost theme={theme} />}
			</LazyBoundary>
			{/* --- MEDIA PLAYBACK (single, app-wide, never unmounted) ---
			    Owns the one <audio>/<video> element so playback survives switching
			    tabs and agents. Media never gets a tab: it renders only as the
			    floating player, which the user can drag anywhere. See
			    MediaPlaybackHost. */}
			<MediaPlaybackHost theme={theme} />
			{/* --- THROUGHPUT GAUGE (single, app-wide; Encore Feature) ---
			    Floating tokens/sec dial. Renders nothing and listens to nothing
			    while the throughputGauge flag is off. See ThroughputGaugeHost. */}
			<ThroughputGaugeHost theme={theme} />
			<LazyBoundary
				errorFallback={
					thoughtStreamOpen
						? renderLazyOverlayErrorFallback(theme, 'Thought Stream', () => {
								useThoughtStreamStore.getState().closePanel();
								setHasOpenedThoughtStream(false);
							})
						: null
				}
			>
				{shouldMountThoughtStream && <ThoughtStreamPanel theme={theme} />}
			</LazyBoundary>
			{/* --- CONTEXT TIMELINE (single, app-wide; opened from the header gauge) --- */}
			<LazyBoundary
				errorFallback={
					contextTimelineOpen
						? renderLazyOverlayErrorFallback(theme, 'Context Timeline', () =>
								useContextTimelineStore.getState().closePanel()
							)
						: null
				}
			>
				{contextTimelineOpen && <ContextTimelinePanel theme={theme} />}
			</LazyBoundary>
			{/* --- PERMISSION PROMPT (Claude Code standard mode; portal) --- */}
			<PermissionPrompt theme={theme} />
			{/* --- A CAPPELLA VOICE HUD (single, app-wide; Encore-gated) ---
			    Owns the one `acappella:event` subscription, so it is mounted
			    unconditionally and gates itself: a second mount would project every
			    protocol event twice. Renders nothing, and subscribes to nothing,
			    while the Encore Feature is off. */}
			<VoiceHud theme={theme} enabled={aCappellaEnabled} />
			{/* Live voice captions over the workspace; gated on the same flag. */}
			<VoiceCaptions theme={theme} />
			{/* Native protocol interactions are opt-in and independent of the current relay. */}
			<HarnessInteractionPrompt theme={theme} />
			{/* --- USAGE DATA SCAN PROGRESS (single, app-wide) ---
			    A version upgrade re-reads all session history once; this shows it
			    as a modal, then a corner card, instead of a silent stall. */}
			<StatsIndexingHost theme={theme} />
			{/* --- AGENT MODALS ---
			    Reports and forms agents open with maestro-cli modal, in one frame
			    Maestro draws around all of them. Renders nothing while none is open. */}
			<AgentModalHost theme={theme} />
			{/* --- CURTAINS ---
			    The theatre curtain over the whole window (Cmd+K "Curtains", its
			    hotkey, or maestro-cli curtains). Renders nothing while open. */}
			<CurtainsHost theme={theme} />
			{/* --- CONCERTO ---
			    Cadenzas float over the app; the movement stage lives in its own
			    resizable window (Alt+C / command palette / hamburger menu). Both stay
			    MOUNTED while hidden so an interactive panel keeps its state. */}
			<LazyBoundary
				errorFallback={
					concertoEnabled && hasActiveCadenzas
						? renderLazyOverlayErrorFallback(theme, 'Cadenza overlay', () =>
								useCadenzaStore.getState().clearCadenzas()
							)
						: null
				}
			>
				{concertoEnabled && <CadenzaLayer theme={theme} />}
			</LazyBoundary>
			<LazyBoundary
				errorFallback={
					concertoEnabled && concertoStageOpen
						? renderLazyOverlayErrorFallback(theme, 'Concerto Stage', () =>
								useModalStore.getState().closeModal('concertoStage')
							)
						: null
				}
			>
				{concertoEnabled && <ConcertoStageModal theme={theme} />}
			</LazyBoundary>
		</div>
	);
}
