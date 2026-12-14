/**
 * AppShell - spatial layout for MaestroConsoleInner.
 *
 * Owns the shell chrome (title bar, sidebars, center workspace, overlays).
 * Modal wiring and complex view assembly (AppModals, group chat, log viewer)
 * stay in App.tsx and are passed in as slots.
 */

import React, { lazy, useEffect, useState, type ComponentProps, type ReactNode } from 'react';
import { WifiOff, RefreshCw } from 'lucide-react';
import { LazyBoundary } from './LazyBoundary';
import { isWebDesktop } from '../utils/runtimeContext';
import { WEB_BRIDGE_STATE_EVENT } from '../../shared/bridgeError';
import { shouldShowAppTitleStrip } from '../utils/appTitleStrip';
import { SessionList } from './SessionList';
import { RightPanel, type RightPanelHandle } from './RightPanel';
import { MainPanel, type MainPanelHandle } from './MainPanel';
import { FederationSettingsConflictsModal } from './HostedAgentSettings';
import { EmptyStateView } from './EmptyStateView';
import { AgentsLoadingView } from './AgentsLoadingView';
import { ErrorBoundary } from './ErrorBoundary';
import { usePhoneLayout } from '../hooks/ui/useViewportBreakpoint';
import { PluginPanelSlot } from './plugins/PluginPanelSlot';
import { ToastContainer } from './Toast';
import { CenterFlash } from './CenterFlash';
import { ImageContextMenuHost } from './ImageContextMenuHost';
import { SecretScreenConfirmHost } from './SecretScreenConfirmHost';
import { DictationHost } from './DictationHost';
import { ZoomViewerHost } from './ZoomViewer';
import { PathPickerHost } from './PathPicker/PathPickerModal';
import { MediaPlaybackHost } from './MediaPlayback';
import { ThroughputGaugeHost } from './ThroughputGauge';
import { ThoughtStreamPanel } from './ThoughtStreamPanel';
import { ContextTimelinePanel } from './ContextTimelinePanel';
import { PermissionPrompt } from './PermissionPrompt';
import { HarnessInteractionPrompt } from './HarnessInteractionPrompt';
import { StatsIndexingHost } from './StatsIndexing/StatsIndexingHost';
import { CurtainsHost } from './Curtains/CurtainsHost';
const CadenzaLayer = lazy(() => import('./Cadenza').then((m) => ({ default: m.CadenzaLayer })));
const ConcertoStageModal = lazy(() =>
	import('./Concerto/ConcertoStageModal').then((m) => ({ default: m.ConcertoStageModal }))
);
import { VoiceHud } from './ACappella';
import { useCadenzaStore } from '../stores/cadenzaStore';
import { useMovementStore } from '../stores/movementStore';
import { selectActiveSession, useSessionStore } from '../stores/sessionStore';
import type { Group, GroupChat, Theme } from '../types';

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
	drawerCloseSwipeHandlers: React.HTMLAttributes<HTMLDivElement>;
	/**
	 * Drawer-OPENING swipes, spread on the shell root. Already gated on where a
	 * touch starts (useEdgeSwipeHandlers) and empty when disabled, so the shell
	 * never has to know about edges.
	 */
	edgeSwipeHandlers: React.HTMLAttributes<HTMLDivElement>;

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
	drawerCloseSwipeHandlers,
	edgeSwipeHandlers,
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
		isMdDownViewport,
	});

	return (
		<div
			// `font-mono` is deliberately absent. It resolves to the CODE face now
			// (see tailwind.config.mjs), which is not what the shell wants, and it
			// was already dead here - the inline fontFamily below has always won.
			className={`flex maestro-app-shell w-full overflow-hidden transition-colors duration-300 ${
				showTitleBar ? 'pt-10' : 'pt-0'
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
				} as React.CSSProperties
			}
			// Drawer-opening edge swipes (phones). Empty unless a drawer may open.
			{...edgeSwipeHandlers}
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
						<RefreshCw className="w-3.5 h-3.5 animate-spin shrink-0" />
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
					className="chrome-sheen fixed top-0 left-0 right-0 h-10 flex items-center justify-center"
					style={
						{
							WebkitAppRegion: 'drag',
							backgroundColor: theme.colors.bgTitleBar ?? theme.colors.bgMain,
						} as React.CSSProperties
					}
				>
					{activeGroupChatId ? (
						<span
							className="text-xs select-none opacity-50"
							style={{ color: theme.colors.textDim }}
						>
							Maestro Group Chat:{' '}
							{groupChats.find((c) => c.id === activeGroupChatId)?.name || 'Unknown'}
						</span>
					) : (
						hasTitleSession &&
						titleSessionName && (
							<span
								className="text-xs select-none opacity-50"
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

			{/* On a narrow viewport the panels are drawers, and on a phone they cover
			    the whole screen - including the backdrop that carries the close-swipe
			    handlers below. So the drawers carry them too: a `display: contents`
			    wrapper adds no box, but React events from inside the panel still
			    bubble through it. useSwipeGestures only preventDefaults once a
			    gesture locks HORIZONTAL, so vertical scrolling inside the drawer is
			    untouched, and neither drawer scrolls sideways. */}
			{!isMobileLandscape && hasSessions && (
				<ErrorBoundary>
					<div
						className="contents"
						data-testid="left-drawer-swipe-host"
						{...(isNarrowViewport ? drawerCloseSwipeHandlers : {})}
					>
						<SessionList {...sessionListProps} />
					</div>
				</ErrorBoundary>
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
						{...drawerCloseSwipeHandlers}
						aria-hidden
					/>
				)}

			{logViewer}

			{groupChatView}

			{hasSessions && !activeGroupChatId && !logViewerOpen && (
				<MainPanel ref={mainPanelRef} {...mainPanelProps} />
			)}

			{/* Federation: settings of hosted agents. */}
			<FederationSettingsConflictsModal theme={theme} />

			<PluginPanelSlot
				theme={theme}
				placement="main"
				className="flex flex-col flex-1 min-w-0 overflow-hidden"
			/>

			{!isMobileLandscape && hasSessions && !activeGroupChatId && !logViewerOpen && (
				<ErrorBoundary>
					<div
						className="contents"
						data-testid="right-drawer-swipe-host"
						{...(isMdDownViewport ? drawerCloseSwipeHandlers : {})}
					>
						<RightPanel ref={rightPanelRef} {...rightPanelProps} />
					</div>
				</ErrorBoundary>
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
			{/* --- DICTATION (single, app-wide) ---
			    Mirrors the dictation task's readiness for every DictationButton,
			    classifies the `dictate` shortcut's press, and draws the pill that
			    says a microphone is recording. See DictationHost. */}
			<DictationHost theme={theme} />
			{/* --- ZOOM VIEWER (single, app-wide) ---
			    Full-screen pan/zoom for any diagram or image. Opened by expand
			    buttons and the image right-click menu via openZoomViewer(). */}
			<ZoomViewerHost theme={theme} />
			{/* --- PATH PICKER (single, app-wide) ---
			    Browse for a folder or file on an agent's remote. Opened by
			    pickDirectory() / pickFile() in services/pathPicker.ts. */}
			<PathPickerHost theme={theme} />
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
			<ThoughtStreamPanel theme={theme} />
			{/* --- CONTEXT TIMELINE (single, app-wide; opened from the header gauge) --- */}
			<ContextTimelinePanel theme={theme} />
			{/* --- PERMISSION PROMPT (Claude Code standard mode; portal) --- */}
			<PermissionPrompt theme={theme} />
			{/* --- A CAPPELLA VOICE HUD (single, app-wide; Encore-gated) ---
			    Owns the one `acappella:event` subscription, so it is mounted
			    unconditionally and gates itself: a second mount would project every
			    protocol event twice. Renders nothing, and subscribes to nothing,
			    while the Encore Feature is off. */}
			<VoiceHud theme={theme} enabled={aCappellaEnabled} />
			{/* Native protocol interactions are opt-in and independent of the current relay. */}
			<HarnessInteractionPrompt theme={theme} />
			{/* --- USAGE DATA SCAN PROGRESS (single, app-wide) ---
			    A version upgrade re-reads all session history once; this shows it
			    as a modal, then a corner card, instead of a silent stall. */}
			<StatsIndexingHost theme={theme} />
			{/* --- CURTAINS ---
			    The theatre curtain over the whole window (Cmd+K "Curtains", its
			    hotkey, or maestro-cli curtains). Renders nothing while open. */}
			<CurtainsHost theme={theme} />
			{/* --- CONCERTO ---
			    Cadenzas float over the app; the movement stage lives in its own
			    resizable window (Alt+C / command palette / hamburger menu). Both stay
			    MOUNTED while hidden so an interactive panel keeps its state. */}
			{concertoEnabled && (
				<>
					<LazyBoundary>
						<CadenzaLayer theme={theme} />
					</LazyBoundary>
					<LazyBoundary>
						<ConcertoStageModal theme={theme} />
					</LazyBoundary>
				</>
			)}
		</div>
	);
}
