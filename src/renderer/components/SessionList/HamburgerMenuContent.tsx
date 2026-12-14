import {
	Bell,
	Wand2,
	Plus,
	Settings,
	Keyboard,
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
	Link2,
	PencilLine,
} from 'lucide-react';
import type { Theme } from '../../types';
import { formatShortcutKeys } from '../../utils/shortcutFormatter';
import { useSettingsStore } from '../../stores/settingsStore';
import { getModalActions } from '../../stores/modalStore';
import { buildMaestroUrl } from '../../utils/buildMaestroUrl';
import { openUiSurface } from '../../utils/openUiSurface';
import { openUrl } from '../../utils/openUrl';
import { useModalStore } from '../../stores/modalStore';
import { isWebDesktop } from '../../utils/runtimeContext';
import { currentWebLoginUser, signOutWebLogin } from '../../services/webLoginSession';
import { openPromptLinks, promptLinksAvailable } from '../../services/promptLinks';
import { usePhoneLayout } from '../../hooks/ui/useViewportBreakpoint';
import { ShortcutHint } from '../ui/ShortcutHint';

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
	// A phone has no keyboard and no room for a guided tour's anchored
	// callouts, so the two entries that exist only for those are not offered.
	// (The chord badges beside every other row are hidden by CSS via
	// data-shortcut-hint.)
	const phone = usePhoneLayout();
	// Only a browser that actually signed in has somewhere to sign out to. On
	// the desktop there is no session and no login page, so the row is absent
	// rather than disabled.
	const webLoginUser = isWebDesktop() ? currentWebLoginUser() : null;
	const {
		setShortcutsHelpOpen,
		setSettingsModalOpen,
		setLogViewerOpen,
		setProcessMonitorOpen,
		setUsageDashboardOpen,
		setSymphonyModalOpen,
		setDirectorNotesOpen,
		setCueModalOpen,
		setPianolaModalOpen,
		setConcertoStageOpen,
		setUpdateCheckModalOpen,
		setAboutModalOpen,
		setQuickActionOpen,
	} = getModalActions();

	return (
		<div className="p-1">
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
					<span
						className="text-xs font-mono px-1.5 py-0.5 rounded"
						data-shortcut-hint=""
						style={{ backgroundColor: theme.colors.bgActivity, color: theme.colors.textDim }}
					>
						{shortcuts.newInstance ? formatShortcutKeys(shortcuts.newInstance.keys) : '⌘N'}
					</span>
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
					<span
						className="text-xs font-mono px-1.5 py-0.5 rounded"
						data-shortcut-hint=""
						style={{ backgroundColor: theme.colors.bgActivity, color: theme.colors.textDim }}
					>
						{shortcuts.openWizard ? formatShortcutKeys(shortcuts.openWizard.keys) : '⇧⌘N'}
					</span>
				</button>
			)}
			<button
				onClick={() => {
					setQuickActionOpen(true);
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
				<span
					className="text-xs font-mono px-1.5 py-0.5 rounded"
					data-shortcut-hint=""
					style={{ backgroundColor: theme.colors.bgActivity, color: theme.colors.textDim }}
				>
					{shortcuts.quickAction ? formatShortcutKeys(shortcuts.quickAction.keys) : '⌘K'}
				</span>
			</button>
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
						setShortcutsHelpOpen(true);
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
					<span
						className="text-xs font-mono px-1.5 py-0.5 rounded"
						data-shortcut-hint=""
						style={{ backgroundColor: theme.colors.bgActivity, color: theme.colors.textDim }}
					>
						{formatShortcutKeys(shortcuts.help.keys)}
					</span>
				</button>
			)}
			<button
				onClick={() => {
					setSettingsModalOpen(true);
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
				<span
					className="text-xs font-mono px-1.5 py-0.5 rounded"
					data-shortcut-hint=""
					style={{ backgroundColor: theme.colors.bgActivity, color: theme.colors.textDim }}
				>
					{formatShortcutKeys(shortcuts.settings.keys)}
				</span>
			</button>
			<button
				onClick={() => {
					setLogViewerOpen(true);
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
				<span
					className="text-xs font-mono px-1.5 py-0.5 rounded"
					data-shortcut-hint=""
					style={{ backgroundColor: theme.colors.bgActivity, color: theme.colors.textDim }}
				>
					{formatShortcutKeys(shortcuts.systemLogs.keys)}
				</span>
			</button>
			<button
				onClick={() => {
					setProcessMonitorOpen(true);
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
				<span
					className="text-xs font-mono px-1.5 py-0.5 rounded"
					data-shortcut-hint=""
					style={{ backgroundColor: theme.colors.bgActivity, color: theme.colors.textDim }}
				>
					{formatShortcutKeys(shortcuts.processMonitor.keys)}
				</span>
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
				{shortcuts.switchAccount?.keys.length ? (
					<span
						data-shortcut-hint=""
						className="text-xs font-mono px-1.5 py-0.5 rounded"
						style={{ backgroundColor: theme.colors.bgActivity, color: theme.colors.textDim }}
					>
						{formatShortcutKeys(shortcuts.switchAccount.keys)}
					</span>
				) : null}
			</button>
			<div className="my-1 border-t" style={{ borderColor: theme.colors.border }} />
			{/* Features, in alphabetical order. Keep new entries sorted by label. */}
			{encoreFeatures.concerto && (
				<button
					onClick={() => {
						setConcertoStageOpen(true);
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
						<span
							className="text-xs font-mono px-1.5 py-0.5 rounded"
							data-shortcut-hint=""
							style={{ backgroundColor: theme.colors.bgActivity, color: theme.colors.textDim }}
						>
							{formatShortcutKeys(shortcuts.toggleConcerto.keys)}
						</span>
					)}
				</button>
			)}
			{encoreFeatures.directorNotes && (
				<button
					onClick={() => {
						setDirectorNotesOpen(true);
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
						<span
							className="text-xs font-mono px-1.5 py-0.5 rounded"
							data-shortcut-hint=""
							style={{ backgroundColor: theme.colors.bgActivity, color: theme.colors.textDim }}
						>
							{formatShortcutKeys(shortcuts.directorNotes.keys)}
						</span>
					)}
				</button>
			)}
			{encoreFeatures.maestroCue && (
				<button
					onClick={() => {
						setCueModalOpen(true);
						setMenuOpen(false);
					}}
					className="w-full flex items-center gap-3 px-3 py-2.5 rounded-md hover:bg-white/10 transition-colors text-left"
				>
					<Zap className="w-5 h-5" style={{ color: theme.colors.accent }} />
					<div className="flex-1">
						<div className="text-sm font-medium" style={{ color: theme.colors.textMain }}>
							Maestro Cue
						</div>
						<div className="text-xs" style={{ color: theme.colors.textDim }}>
							Event-driven automation
						</div>
					</div>
					{shortcuts.openCue && (
						<span
							className="text-xs font-mono px-1.5 py-0.5 rounded"
							data-shortcut-hint=""
							style={{ backgroundColor: theme.colors.bgActivity, color: theme.colors.textDim }}
						>
							{formatShortcutKeys(shortcuts.openCue.keys)}
						</span>
					)}
				</button>
			)}
			{encoreFeatures.symphony && (
				<button
					onClick={() => {
						setSymphonyModalOpen(true);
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
					<span
						className="text-xs font-mono px-1.5 py-0.5 rounded"
						data-shortcut-hint=""
						style={{ backgroundColor: theme.colors.bgActivity, color: theme.colors.textDim }}
					>
						{shortcuts.openSymphony ? formatShortcutKeys(shortcuts.openSymphony.keys) : '⌥⌘Y'}
					</span>
				</button>
			)}
			{encoreFeatures.pianola && (
				<button
					onClick={() => {
						setPianolaModalOpen(true);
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
					{shortcuts.openPromptLinks && (
						<span
							className="text-xs font-mono px-1.5 py-0.5 rounded"
							data-shortcut-hint=""
							style={{ backgroundColor: theme.colors.bgActivity, color: theme.colors.textDim }}
						>
							{formatShortcutKeys(shortcuts.openPromptLinks.keys)}
						</span>
					)}
				</button>
			)}
			{encoreFeatures.usageStats && (
				<button
					onClick={() => {
						setUsageDashboardOpen(true);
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
					<span
						className="text-xs font-mono px-1.5 py-0.5 rounded"
						data-shortcut-hint=""
						style={{ backgroundColor: theme.colors.bgActivity, color: theme.colors.textDim }}
					>
						{formatShortcutKeys(shortcuts.usageDashboard.keys)}
					</span>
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
						setUpdateCheckModalOpen(true);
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
			<button
				onClick={() => {
					setAboutModalOpen(true);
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
