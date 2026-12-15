import { useEffect, useState } from 'react';
import {
	Bell,
	Lightbulb,
	Wand2,
	Plus,
	Settings,
	Keyboard,
	ScanEye,
	ScrollText,
	Cpu,
	ExternalLink,
	Info,
	Download,
	Compass,
	Globe,
	BookOpen,
	BarChart3,
	Music,
	Command,
	Zap,
	UserRoundCog,
	Music2,
	LogOut,
	MessageCircle,
	Gauge,
	Link2,
	Network,
	ScanSearch,
	MonitorSmartphone,
	Sparkles,
	Terminal,
	Layers,
	Ticket,
	PencilLine,
	RotateCcw,
} from 'lucide-react';
import type { Theme } from '../../types';
import { ShortcutHint } from '../ui/ShortcutHint';
import { useSettingsStore } from '../../stores/settingsStore';
import { notifyToast } from '../../stores/notificationStore';
import { useModalStore } from '../../stores/modalStore';
import { useThroughputGaugeStore } from '../../stores/throughputGaugeStore';
import { useCrewStore } from '../../stores/crewStore';
import { useOmpWorkbenchStore } from '../../stores/ompWorkbenchStore';
import { useRestartPendingStore } from '../../stores/restartPendingStore';
import { useIsLifecycleOwner } from '../../contexts/WindowContext';
import { buildMaestroUrl } from '../../utils/buildMaestroUrl';
import { openUiSurface } from '../../utils/openUiSurface';
import { openUrl } from '../../utils/openUrl';
import { isWebDesktop } from '../../utils/runtimeContext';
import { canOpenComputerHistory } from '../../utils/computerHistoryAvailability';
import { currentWebLoginUser, signOutWebLogin } from '../../services/webLoginSession';
import { openPromptLinks, promptLinksAvailable } from '../../services/promptLinks';
import { usePhoneLayout } from '../../hooks/ui/useViewportBreakpoint';
import { useAddableHostedAgentCount } from '../../hooks/federation/useAgentLift';

/** Stable fallback so the selector never hands React a fresh array. */
const NO_QUICK_CHAT_HOTKEY: string[] = [];

interface HamburgerMenuContentProps {
	theme: Theme;
	onNewAgentSession?: () => void;
	openWizard?: () => void;
	startTour?: () => void;
	setMenuOpen: (open: boolean) => void;
}

export function HamburgerMenuContent({
	theme,
	onNewAgentSession,
	openWizard,
	startTour,
	setMenuOpen,
}: HamburgerMenuContentProps) {
	const shortcuts = useSettingsStore((s) => s.shortcuts);
	const encoreFeatures = useSettingsStore((s) => s.encoreFeatures);
	const notificationCenterEnabled = useSettingsStore((s) => s.notificationCenterEnabled);
	const autoRunDisabled = useSettingsStore((s) => s.autoRunDisabled);
	const quickChatHotkey =
		useSettingsStore((s) => s.quickChatSettings?.hotkey) ?? NO_QUICK_CHAT_HOTKEY;
	// A phone has no keyboard and no room for a guided tour's anchored
	// callouts, so the two entries that exist only for those are not offered.
	// (The chord badges beside every other row are hidden by CSS via
	// data-shortcut-hint.)
	const phone = usePhoneLayout();
	const hostedAgentsOn = useSettingsStore((s) => s.federationHostedAgents === true);
	const addableHostedAgentCount = useAddableHostedAgentCount();
	// Only a browser that actually signed in has somewhere to sign out to. On
	// the desktop there is no session and no login page, so the row is absent
	// rather than disabled. The cookie outlives the feature, so the row also
	// needs the Encore flag: with Web Login off there is no session to end.
	const webLoginEnabled = useSettingsStore((s) => s.encoreFeatures.webLogin === true);
	const crewActiveTaskCount = useCrewStore((s) => s.status?.activeTaskCount ?? 0);
	const crewEngagedCount = useCrewStore((s) => s.status?.engagedPersonaCount ?? 0);
	const webLoginUser = isWebDesktop() && webLoginEnabled ? currentWebLoginUser() : null;
	const openModal = useModalStore.getState().openModal;
	const isLifecycleOwner = useIsLifecycleOwner();
	const restartMode = useRestartPendingStore((s) => s.mode);
	const requestRestart = useRestartPendingStore((s) => s.requestRestart);
	const cancelRestart = useRestartPendingStore((s) => s.cancel);

	const [pendingCueEscalations, setPendingCueEscalations] = useState(0);
	useEffect(() => {
		if (!encoreFeatures.maestroCue) {
			setPendingCueEscalations(0);
			return;
		}
		const cuePolicyApi = typeof window !== 'undefined' ? window.maestro?.cuePolicy : undefined;
		if (!cuePolicyApi?.listEscalations) return;
		let cancelled = false;
		void cuePolicyApi
			.listEscalations()
			.then((items) => {
				if (!cancelled && Array.isArray(items)) {
					setPendingCueEscalations(items.filter((e) => e.status === 'pending').length);
				}
			})
			.catch(() => {
				// Best-effort badge only; HamburgerMenu never blocks on policy fetch.
			});
		return () => {
			cancelled = true;
		};
	}, [encoreFeatures.maestroCue]);

	return (
		<div className="p-1 max-h-[calc(100vh-72px)] overflow-y-auto scrollbar-thin">
			{onNewAgentSession && (
				<button
					onClick={() => {
						onNewAgentSession();
						setMenuOpen(false);
					}}
					className="w-full flex items-center gap-3 px-3 py-2.5 rounded-md hover:bg-white/10 transition-colors text-left"
				>
					<Plus className="w-5 h-5" style={{ color: theme.colors.accent }} />
					<div className="flex-1">
						<div className="text-sm font-medium" style={{ color: theme.colors.textMain }}>
							New Agent
						</div>
						<div className="text-xs" style={{ color: theme.colors.textDim }}>
							Create a new agent session
						</div>
					</div>
					<ShortcutHint theme={theme} keys={shortcuts.newInstance?.keys ?? []} />
				</button>
			)}
			{openWizard && (
				<button
					onClick={() => {
						openWizard();
						setMenuOpen(false);
					}}
					className="w-full flex items-center gap-3 px-3 py-2.5 rounded-md hover:bg-white/10 transition-colors text-left"
				>
					<Wand2 className="w-5 h-5" style={{ color: theme.colors.accent }} />
					<div className="flex-1">
						<div className="text-sm font-medium" style={{ color: theme.colors.textMain }}>
							New Agent Wizard
						</div>
						<div className="text-xs" style={{ color: theme.colors.textDim }}>
							Get started with AI
						</div>
					</div>
					<ShortcutHint theme={theme} keys={shortcuts.openWizard?.keys ?? []} />
				</button>
			)}
			{hostedAgentsOn && !isWebDesktop() && (
				<button
					type="button"
					onClick={() => {
						useModalStore.getState().openModal('linkStation');
						setMenuOpen(false);
					}}
					className="w-full flex items-center gap-3 px-3 py-2.5 rounded-md hover:bg-white/10 transition-colors text-left"
				>
					<Network className="w-5 h-5" style={{ color: theme.colors.accent }} />
					<div className="flex-1">
						<div className="text-sm font-medium" style={{ color: theme.colors.textMain }}>
							Link Station...
						</div>
						<div className="text-xs" style={{ color: theme.colors.textDim }}>
							Show a host’s agents in your Left Bar
						</div>
					</div>
				</button>
			)}
			{addableHostedAgentCount > 0 && (
				<button
					type="button"
					onClick={() => {
						useModalStore.getState().openModal('addHostedAgent');
						setMenuOpen(false);
					}}
					className="w-full flex items-center gap-3 px-3 py-2.5 rounded-md hover:bg-white/10 transition-colors text-left"
				>
					<Plus className="w-5 h-5" style={{ color: theme.colors.accent }} />
					<div className="text-sm font-medium" style={{ color: theme.colors.textMain }}>
						Add Hosted Agent...
					</div>
				</button>
			)}
			<button
				onClick={() => {
					openModal('quickAction', { initialMode: 'main' });
					setMenuOpen(false);
				}}
				className="w-full flex items-center gap-3 px-3 py-2.5 rounded-md hover:bg-white/10 transition-colors text-left"
			>
				<Command className="w-5 h-5" style={{ color: theme.colors.accent }} />
				<div className="flex-1">
					<div className="text-sm font-medium" style={{ color: theme.colors.textMain }}>
						Command Palette
					</div>
					<div className="text-xs" style={{ color: theme.colors.textDim }}>
						Quick actions and navigation
					</div>
				</div>
				<ShortcutHint theme={theme} keys={shortcuts.quickAction?.keys ?? []} />
			</button>
			{notificationCenterEnabled && (
				<button
					onClick={() => {
						openUiSurface('notification-center');
						setMenuOpen(false);
					}}
					className="w-full flex items-center gap-3 px-3 py-2.5 rounded-md hover:bg-white/10 transition-colors text-left"
				>
					<Bell className="w-5 h-5" style={{ color: theme.colors.accent }} />
					<div className="flex-1">
						<div className="text-sm font-medium" style={{ color: theme.colors.textMain }}>
							Notification Center
						</div>
						<div className="text-xs" style={{ color: theme.colors.textDim }}>
							Unread notifications and history
						</div>
					</div>
					<ShortcutHint keys={shortcuts.openNotificationCenter?.keys ?? []} theme={theme} />
				</button>
			)}
			<button
				onClick={() => {
					openUiSurface('did-you-know');
					setMenuOpen(false);
				}}
				className="w-full flex items-center gap-3 px-3 py-2.5 rounded-md hover:bg-white/10 transition-colors text-left"
			>
				<Lightbulb className="w-5 h-5" style={{ color: theme.colors.accent }} />
				<div className="flex-1">
					<div className="text-sm font-medium" style={{ color: theme.colors.textMain }}>
						Did You Know?
					</div>
					<div className="text-xs" style={{ color: theme.colors.textDim }}>
						Discover a Maestro feature
					</div>
				</div>
				<ShortcutHint theme={theme} keys={shortcuts.didYouKnow?.keys ?? []} />
			</button>
			{!autoRunDisabled && (
				<button
					onClick={() => {
						openUiSurface('auto-run-programme');
						setMenuOpen(false);
					}}
					className="w-full flex items-center gap-3 px-3 py-2.5 rounded-md hover:bg-white/10 transition-colors text-left"
				>
					<Ticket className="w-5 h-5" style={{ color: theme.colors.accent }} />
					<div className="flex-1">
						<div className="text-sm font-medium" style={{ color: theme.colors.textMain }}>
							Auto Run Programme
						</div>
						<div className="text-xs" style={{ color: theme.colors.textDim }}>
							The last finished Auto Run, printed
						</div>
					</div>
					<ShortcutHint theme={theme} keys={shortcuts.autoRunProgramme?.keys ?? []} />
				</button>
			)}
			<button
				onClick={() => {
					openUiSurface('draft-messages');
					setMenuOpen(false);
				}}
				className="w-full flex items-center gap-3 px-3 py-2.5 rounded-md hover:bg-white/10 transition-colors text-left"
			>
				<PencilLine className="w-5 h-5" style={{ color: theme.colors.accent }} />
				<div className="flex-1">
					<div className="text-sm font-medium" style={{ color: theme.colors.textMain }}>
						Draft Messages
					</div>
					<div className="text-xs" style={{ color: theme.colors.textDim }}>
						Review and send unsent drafts
					</div>
				</div>
				<ShortcutHint keys={shortcuts.sendAllDrafts?.keys ?? []} theme={theme} />
			</button>
			{startTour && !phone && (
				<button
					onClick={() => {
						startTour();
						setMenuOpen(false);
					}}
					className="w-full flex items-center gap-3 px-3 py-2.5 rounded-md hover:bg-white/10 transition-colors text-left"
				>
					<Compass className="w-5 h-5" style={{ color: theme.colors.accent }} />
					<div className="flex-1">
						<div className="text-sm font-medium" style={{ color: theme.colors.textMain }}>
							Introductory Tour
						</div>
						<div className="text-xs" style={{ color: theme.colors.textDim }}>
							Learn how to use Maestro
						</div>
					</div>
				</button>
			)}
			{!phone && (
				<button
					onClick={() => {
						openModal('shortcutsHelp');
						setMenuOpen(false);
					}}
					className="w-full flex items-center gap-3 px-3 py-2.5 rounded-md hover:bg-white/10 transition-colors text-left"
				>
					<Keyboard className="w-5 h-5" style={{ color: theme.colors.accent }} />
					<div className="flex-1">
						<div className="text-sm font-medium" style={{ color: theme.colors.textMain }}>
							Keyboard Shortcuts
						</div>
						<div className="text-xs" style={{ color: theme.colors.textDim }}>
							View all available shortcuts
						</div>
					</div>
					<ShortcutHint theme={theme} keys={shortcuts.help?.keys ?? []} />
				</button>
			)}
			{!isWebDesktop() && (
				<button
					onClick={() => {
						setMenuOpen(false);
						void window.maestro.webserver.openLitePairing().catch((err: unknown) => {
							notifyToast({
								color: 'red',
								title: 'Device Pairing Unavailable',
								message:
									err instanceof Error
										? err.message
										: 'Could not open Maestro Lite device pairing.',
							});
						});
					}}
					className="w-full flex items-center gap-3 px-3 py-2.5 rounded-md hover:bg-white/10 transition-colors text-left"
				>
					<MonitorSmartphone className="w-5 h-5" style={{ color: theme.colors.accent }} />
					<div className="flex-1">
						<div className="text-sm font-medium" style={{ color: theme.colors.textMain }}>
							Connect Another Device
						</div>
						<div className="text-xs" style={{ color: theme.colors.textDim }}>
							Pair Maestro Lite over Tailscale or LAN
						</div>
					</div>
				</button>
			)}
			<button
				onClick={() => {
					openModal('settings');
					setMenuOpen(false);
				}}
				className="w-full flex items-center gap-3 px-3 py-2.5 rounded-md hover:bg-white/10 transition-colors text-left"
			>
				<Settings className="w-5 h-5" style={{ color: theme.colors.accent }} />
				<div className="flex-1">
					<div className="text-sm font-medium" style={{ color: theme.colors.textMain }}>
						Settings
					</div>
					<div className="text-xs" style={{ color: theme.colors.textDim }}>
						Configure preferences
					</div>
				</div>
				<ShortcutHint theme={theme} keys={shortcuts.settings?.keys ?? []} />
			</button>
			<button
				onClick={() => {
					openModal('logViewer');
					setMenuOpen(false);
				}}
				className="w-full flex items-center gap-3 px-3 py-2.5 rounded-md hover:bg-white/10 transition-colors text-left"
			>
				<ScrollText className="w-5 h-5" style={{ color: theme.colors.accent }} />
				<div className="flex-1">
					<div className="text-sm font-medium" style={{ color: theme.colors.textMain }}>
						System Logs
					</div>
					<div className="text-xs" style={{ color: theme.colors.textDim }}>
						View application logs
					</div>
				</div>
				<ShortcutHint theme={theme} keys={shortcuts.systemLogs?.keys ?? []} />
			</button>
			<button
				onClick={() => {
					openModal('processMonitor');
					setMenuOpen(false);
				}}
				className="w-full flex items-center gap-3 px-3 py-2.5 rounded-md hover:bg-white/10 transition-colors text-left"
			>
				<Cpu className="w-5 h-5" style={{ color: theme.colors.accent }} />
				<div className="flex-1">
					<div className="text-sm font-medium" style={{ color: theme.colors.textMain }}>
						Process Monitor
					</div>
					<div className="text-xs" style={{ color: theme.colors.textDim }}>
						View running processes
					</div>
				</div>
				<ShortcutHint theme={theme} keys={shortcuts.processMonitor?.keys ?? []} />
			</button>
			<button
				onClick={() => {
					useModalStore.getState().openModal('accountSwitcher');
					setMenuOpen(false);
				}}
				className="w-full flex items-center gap-3 px-3 py-2.5 rounded-md hover:bg-white/10 transition-colors text-left"
			>
				<UserRoundCog className="w-5 h-5" style={{ color: theme.colors.accent }} />
				<div className="flex-1">
					<div className="text-sm font-medium" style={{ color: theme.colors.textMain }}>
						Switch Account
					</div>
					<div className="text-xs" style={{ color: theme.colors.textDim }}>
						Run this agent on another provider login
					</div>
				</div>
				<ShortcutHint theme={theme} keys={shortcuts.switchAccount?.keys ?? []} />
			</button>
			<div className="my-1 border-t" style={{ borderColor: theme.colors.border }} />
			{/* Features, in alphabetical order. Keep new entries sorted by label. */}
			{canOpenComputerHistory(encoreFeatures) && (
				<button
					onClick={() => {
						openModal('computerHistory');
						setMenuOpen(false);
					}}
					className="w-full flex items-center gap-3 px-3 py-2.5 rounded-md hover:bg-white/10 transition-colors text-left"
				>
					<ScanEye className="w-5 h-5" style={{ color: theme.colors.accent }} />
					<div className="flex-1">
						<div className="text-sm font-medium" style={{ color: theme.colors.textMain }}>
							Computer History
						</div>
						<div className="text-xs" style={{ color: theme.colors.textDim }}>
							What you saw and typed across apps
						</div>
					</div>
					{shortcuts.computerHistory && (
						<ShortcutHint theme={theme} keys={shortcuts.computerHistory?.keys ?? []} />
					)}
				</button>
			)}
			{encoreFeatures.concerto && (
				<button
					onClick={() => {
						openModal('concertoStage');
						setMenuOpen(false);
					}}
					className="w-full flex items-center gap-3 px-3 py-2.5 rounded-md hover:bg-white/10 transition-colors text-left"
				>
					<Music2 className="w-5 h-5" style={{ color: theme.colors.accent }} />
					<div className="flex-1">
						<div className="text-sm font-medium" style={{ color: theme.colors.textMain }}>
							Concerto
						</div>
						<div className="text-xs" style={{ color: theme.colors.textDim }}>
							Agent-composed interactive views
						</div>
					</div>
					{shortcuts.toggleConcerto && (
						<ShortcutHint theme={theme} keys={shortcuts.toggleConcerto?.keys ?? []} />
					)}
				</button>
			)}
			{encoreFeatures.crew && (
				<button
					onClick={() => {
						openModal('crewHq');
						setMenuOpen(false);
					}}
					data-testid="hamburger-crew-hq"
					className="w-full flex items-center gap-3 px-3 py-2.5 rounded-md hover:bg-white/10 transition-colors text-left"
				>
					<Compass className="w-5 h-5" style={{ color: theme.colors.accent }} />
					<div className="flex-1">
						<div className="text-sm font-medium" style={{ color: theme.colors.textMain }}>
							Crew HQ
						</div>
						<div className="text-xs" style={{ color: theme.colors.textDim }}>
							{crewActiveTaskCount > 0
								? `${crewEngagedCount} engaged · ${crewActiveTaskCount} active`
								: 'Live FlashMob stage, UML & dossiers'}
						</div>
					</div>
					{shortcuts.openCrew && (
						<ShortcutHint theme={theme} keys={shortcuts.openCrew?.keys ?? []} />
					)}
				</button>
			)}
			{encoreFeatures.directorNotes && (
				<button
					onClick={() => {
						openModal('directorNotes');
						setMenuOpen(false);
					}}
					className="w-full flex items-center gap-3 px-3 py-2.5 rounded-md hover:bg-white/10 transition-colors text-left"
				>
					<ScrollText className="w-5 h-5" style={{ color: theme.colors.accent }} />
					<div className="flex-1">
						<div className="text-sm font-medium" style={{ color: theme.colors.textMain }}>
							Director's Notes
						</div>
						<div className="text-xs" style={{ color: theme.colors.textDim }}>
							Unified history & AI synopsis
						</div>
					</div>
					{shortcuts.directorNotes && (
						<ShortcutHint theme={theme} keys={shortcuts.directorNotes?.keys ?? []} />
					)}
				</button>
			)}
			{encoreFeatures.maestroCue && (
				<button
					onClick={() => {
						openModal('cueModal');
						setMenuOpen(false);
					}}
					className="w-full flex items-center gap-3 px-3 py-2.5 rounded-md hover:bg-white/10 transition-colors text-left"
				>
					<Zap className="w-5 h-5" style={{ color: theme.colors.accent }} />
					<div className="flex-1">
						<div className="flex items-center gap-1.5">
							<div className="text-sm font-medium" style={{ color: theme.colors.textMain }}>
								Maestro Cue
							</div>
							{pendingCueEscalations > 0 && (
								<span
									className="w-2 h-2 rounded-full shrink-0"
									style={{ backgroundColor: theme.colors.warning }}
									aria-label={`${pendingCueEscalations} pending Cue escalations`}
									data-testid="hamburger-cue-escalation-dot"
								/>
							)}
						</div>
						<div className="text-xs" style={{ color: theme.colors.textDim }}>
							Event-driven automation
						</div>
					</div>
					{shortcuts.openCue && <ShortcutHint theme={theme} keys={shortcuts.openCue?.keys ?? []} />}
				</button>
			)}
			{encoreFeatures.symphony && (
				<button
					onClick={() => {
						openModal('symphony');
						setMenuOpen(false);
					}}
					className="w-full flex items-center gap-3 px-3 py-2.5 rounded-md hover:bg-white/10 transition-colors text-left"
				>
					<Music className="w-5 h-5" style={{ color: theme.colors.accent }} />
					<div className="flex-1">
						<div className="text-sm font-medium" style={{ color: theme.colors.textMain }}>
							Maestro Symphony
						</div>
						<div className="text-xs" style={{ color: theme.colors.textDim }}>
							Contribute to open source
						</div>
					</div>
					<ShortcutHint theme={theme} keys={shortcuts.openSymphony?.keys ?? []} />
				</button>
			)}
			{encoreFeatures.pianola && (
				<button
					onClick={() => {
						openModal('pianolaModal');
						setMenuOpen(false);
					}}
					className="w-full flex items-center gap-3 px-3 py-2.5 rounded-md hover:bg-white/10 transition-colors text-left"
				>
					<Music className="w-5 h-5" style={{ color: theme.colors.accent }} />
					<div className="flex-1">
						<div className="text-sm font-medium" style={{ color: theme.colors.textMain }}>
							Pianola
						</div>
						<div className="text-xs" style={{ color: theme.colors.textDim }}>
							Autonomous manager
						</div>
					</div>
				</button>
			)}
			{promptLinksAvailable(encoreFeatures.promptLinks) && (
				<button
					onClick={() => {
						openPromptLinks();
						setMenuOpen(false);
					}}
					className="w-full flex items-center gap-3 px-3 py-2.5 rounded-md hover:bg-white/10 transition-colors text-left"
				>
					<Link2 className="w-5 h-5" style={{ color: theme.colors.accent }} />
					<div className="flex-1">
						<div className="text-sm font-medium" style={{ color: theme.colors.textMain }}>
							Prompt Links
						</div>
						<div className="text-xs" style={{ color: theme.colors.textDim }}>
							Links that send a prompt to an agent
						</div>
					</div>
					<ShortcutHint theme={theme} keys={shortcuts.openPromptLinks?.keys ?? []} />
				</button>
			)}
			{/* Quick Chat is its own window, which only the Electron app has. */}
			{encoreFeatures.quickChat !== false && !isWebDesktop() && (
				<button
					onClick={() => {
						void window.maestro.quickChat.window('show');
						setMenuOpen(false);
					}}
					className="w-full flex items-center gap-3 px-3 py-2.5 rounded-md hover:bg-white/10 transition-colors text-left"
				>
					<MessageCircle className="w-5 h-5" style={{ color: theme.colors.accent }} />
					<div className="flex-1">
						<div className="text-sm font-medium" style={{ color: theme.colors.textMain }}>
							Quick Chat
						</div>
						<div className="text-xs" style={{ color: theme.colors.textDim }}>
							Floating chat with one agent
						</div>
					</div>
					{quickChatHotkey.length > 0 && <ShortcutHint theme={theme} keys={quickChatHotkey} />}
				</button>
			)}
			{encoreFeatures.recall && (
				<button
					onClick={() => {
						useModalStore.getState().openModal('recall');
						setMenuOpen(false);
					}}
					className="w-full flex items-center gap-3 px-3 py-2.5 rounded-md hover:bg-white/10 transition-colors text-left"
				>
					<ScanSearch className="w-5 h-5" style={{ color: theme.colors.accent }} />
					<div className="flex-1">
						<div className="text-sm font-medium" style={{ color: theme.colors.textMain }}>
							Recall
						</div>
						<div className="text-xs" style={{ color: theme.colors.textDim }}>
							Search every agent's conversations
						</div>
					</div>
					{shortcuts.recall && <ShortcutHint theme={theme} keys={shortcuts.recall.keys} />}
				</button>
			)}
			{encoreFeatures.ompWorkbench && (
				<>
					<button
						onClick={() => {
							useOmpWorkbenchStore.getState().setBgJobsOpen(true);
							setMenuOpen(false);
						}}
						className="w-full flex items-center gap-3 px-3 py-2.5 rounded-md hover:bg-white/10 transition-colors text-left"
					>
						<Terminal className="w-5 h-5" style={{ color: theme.colors.accent }} />
						<div className="flex-1">
							<div className="text-sm font-medium" style={{ color: theme.colors.textMain }}>
								Background Jobs &amp; Workers
							</div>
							<div className="text-xs" style={{ color: theme.colors.textDim }}>
								Inspect running jobs and delegated subagents
							</div>
						</div>
						{shortcuts.ompBackgroundJobs && (
							<ShortcutHint theme={theme} keys={shortcuts.ompBackgroundJobs.keys} />
						)}
					</button>
					<button
						onClick={() => {
							useOmpWorkbenchStore.getState().setStackPopoverOpen(true);
							setMenuOpen(false);
						}}
						className="w-full flex items-center gap-3 px-3 py-2.5 rounded-md hover:bg-white/10 transition-colors text-left"
					>
						<Layers className="w-5 h-5" style={{ color: theme.colors.accent }} />
						<div className="flex-1">
							<div className="text-sm font-medium" style={{ color: theme.colors.textMain }}>
								Roles, Modes &amp; Agents
							</div>
							<div className="text-xs" style={{ color: theme.colors.textDim }}>
								Switch roles, effort, or launch custom specialist agents
							</div>
						</div>
						{shortcuts.ompStackSwitcher && (
							<ShortcutHint theme={theme} keys={shortcuts.ompStackSwitcher.keys} />
						)}
					</button>
					<button
						onClick={() => {
							useOmpWorkbenchStore.getState().setTreeModalOpen(true);
							setMenuOpen(false);
						}}
						className="w-full flex items-center gap-3 px-3 py-2.5 rounded-md hover:bg-white/10 transition-colors text-left"
					>
						<Network className="w-5 h-5" style={{ color: theme.colors.accent }} />
						<div className="flex-1">
							<div className="text-sm font-medium" style={{ color: theme.colors.textMain }}>
								Session Tree
							</div>
							<div className="text-xs" style={{ color: theme.colors.textDim }}>
								Navigate branches or fork a warm session
							</div>
						</div>
						{shortcuts.ompSessionTree && (
							<ShortcutHint theme={theme} keys={shortcuts.ompSessionTree.keys} />
						)}
					</button>
					<button
						onClick={() => {
							useOmpWorkbenchStore.getState().setScratchpadLauncherOpen(true);
							setMenuOpen(false);
						}}
						className="w-full flex items-center gap-3 px-3 py-2.5 rounded-md hover:bg-white/10 transition-colors text-left"
					>
						<Sparkles className="w-5 h-5" style={{ color: theme.colors.accent }} />
						<div className="flex-1">
							<div className="text-sm font-medium" style={{ color: theme.colors.textMain }}>
								New Scratchpad Thread
							</div>
							<div className="text-xs" style={{ color: theme.colors.textDim }}>
								Fuzzy folder picker for an ad-hoc thread
							</div>
						</div>
						{shortcuts.newScratchpadThread && (
							<ShortcutHint theme={theme} keys={shortcuts.newScratchpadThread.keys} />
						)}
					</button>
				</>
			)}
			{encoreFeatures.throughputGauge && (
				<button
					onClick={() => {
						useThroughputGaugeStore.getState().toggle();
						setMenuOpen(false);
					}}
					className="w-full flex items-center gap-3 px-3 py-2.5 rounded-md hover:bg-white/10 transition-colors text-left"
				>
					<Gauge className="w-5 h-5" style={{ color: theme.colors.accent }} />
					<div className="flex-1">
						<div className="text-sm font-medium" style={{ color: theme.colors.textMain }}>
							Throughput Gauge
						</div>
						<div className="text-xs" style={{ color: theme.colors.textDim }}>
							Live tokens per second
						</div>
					</div>
					{shortcuts.toggleThroughputGauge && (
						<ShortcutHint theme={theme} keys={shortcuts.toggleThroughputGauge?.keys ?? []} />
					)}
				</button>
			)}
			{encoreFeatures.usageStats && (
				<button
					onClick={() => {
						openModal('usageDashboard');
						setMenuOpen(false);
					}}
					className="w-full flex items-center gap-3 px-3 py-2.5 rounded-md hover:bg-white/10 transition-colors text-left"
				>
					<BarChart3 className="w-5 h-5" style={{ color: theme.colors.accent }} />
					<div className="flex-1">
						<div className="text-sm font-medium" style={{ color: theme.colors.textMain }}>
							Usage Dashboard
						</div>
						<div className="text-xs" style={{ color: theme.colors.textDim }}>
							View usage analytics
						</div>
					</div>
					<ShortcutHint theme={theme} keys={shortcuts.usageDashboard?.keys ?? []} />
				</button>
			)}
			<div className="my-1 border-t" style={{ borderColor: theme.colors.border }} />
			<button
				onClick={() => {
					openUrl(buildMaestroUrl('https://runmaestro.ai'));
					setMenuOpen(false);
				}}
				className="w-full flex items-center gap-3 px-3 py-2.5 rounded-md hover:bg-white/10 transition-colors text-left"
			>
				<Globe className="w-5 h-5" style={{ color: theme.colors.accent }} />
				<div className="flex-1">
					<div className="text-sm font-medium" style={{ color: theme.colors.textMain }}>
						Maestro Website
					</div>
					<div className="text-xs" style={{ color: theme.colors.textDim }}>
						Visit runmaestro.ai
					</div>
				</div>
				<ExternalLink className="w-4 h-4" style={{ color: theme.colors.textDim }} />
			</button>
			<button
				onClick={() => {
					openUrl(buildMaestroUrl('https://docs.runmaestro.ai'));
					setMenuOpen(false);
				}}
				className="w-full flex items-center gap-3 px-3 py-2.5 rounded-md hover:bg-white/10 transition-colors text-left"
			>
				<BookOpen className="w-5 h-5" style={{ color: theme.colors.accent }} />
				<div className="flex-1">
					<div className="text-sm font-medium" style={{ color: theme.colors.textMain }}>
						Documentation
					</div>
					<div className="text-xs" style={{ color: theme.colors.textDim }}>
						See usage docs on docs.runmaestro.ai
					</div>
				</div>
				<ExternalLink className="w-4 h-4" style={{ color: theme.colors.textDim }} />
			</button>
			{/* Check for Updates assumes the user is running the Electron binary
			    directly - it would dump a misleading dialog when the renderer is
			    served through the web-desktop bridge. Hide it in that context. */}
			{!isWebDesktop() && (
				<button
					onClick={() => {
						openModal('updateCheck');
						setMenuOpen(false);
					}}
					className="w-full flex items-center gap-3 px-3 py-2.5 rounded-md hover:bg-white/10 transition-colors text-left"
				>
					<Download className="w-5 h-5" style={{ color: theme.colors.accent }} />
					<div className="flex-1">
						<div className="text-sm font-medium" style={{ color: theme.colors.textMain }}>
							Check for Updates or Rollback
						</div>
						<div className="text-xs" style={{ color: theme.colors.textDim }}>
							Get the latest version, or go back to an earlier one
						</div>
					</div>
				</button>
			)}
			{!isWebDesktop() && isLifecycleOwner && (
				<button
					onClick={() => {
						if (restartMode) {
							cancelRestart();
						} else {
							requestRestart('relaunch');
						}
						setMenuOpen(false);
					}}
					className="w-full flex items-center gap-3 px-3 py-2.5 rounded-md hover:bg-white/10 transition-colors text-left"
				>
					<RotateCcw className="w-5 h-5" style={{ color: theme.colors.accent }} />
					<div className="flex-1">
						<div className="text-sm font-medium" style={{ color: theme.colors.textMain }}>
							{restartMode ? 'Cancel Pending Restart' : 'Restart Maestro When Idle'}
						</div>
						<div className="text-xs" style={{ color: theme.colors.textDim }}>
							{restartMode
								? 'Cancel the scheduled restart'
								: 'Relaunch into the installed build when safe'}
						</div>
					</div>
				</button>
			)}
			<button
				onClick={() => {
					openModal('about');
					setMenuOpen(false);
				}}
				className="w-full flex items-center gap-3 px-3 py-2.5 rounded-md hover:bg-white/10 transition-colors text-left"
			>
				<Info className="w-5 h-5" style={{ color: theme.colors.accent }} />
				<div className="flex-1">
					<div className="text-sm font-medium" style={{ color: theme.colors.textMain }}>
						About Maestro
					</div>
					<div className="text-xs" style={{ color: theme.colors.textDim }}>
						Version, Credits, Stats
					</div>
				</div>
			</button>
			{webLoginUser && (
				<button
					data-testid="hamburger-sign-out"
					onClick={() => {
						setMenuOpen(false);
						void signOutWebLogin();
					}}
					className="w-full flex items-center gap-3 px-3 py-2.5 rounded-md hover:bg-white/10 transition-colors text-left"
				>
					<LogOut className="w-5 h-5" style={{ color: theme.colors.accent }} />
					<div className="flex-1">
						<div className="text-sm font-medium" style={{ color: theme.colors.textMain }}>
							Sign out ({webLoginUser.displayName})
						</div>
						<div className="text-xs" style={{ color: theme.colors.textDim }}>
							End this browser&apos;s Web Login session
						</div>
					</div>
				</button>
			)}
		</div>
	);
}
