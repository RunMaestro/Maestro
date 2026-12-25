import { useEffect, useState, type ReactNode } from 'react';
import {
	Bell,
	Lightbulb,
	Wand2,
	Plus,
	Settings,
	Keyboard,
	KeyRound,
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
	Bot,
	Music,
	Command,
	Zap,
	Music2,
	LogOut,
	MessageCircle,
	Gauge,
	Link2,
	Network,
	ScanSearch,
	Sparkles,
	Terminal,
	Layers,
	PencilLine,
	PenTool,
	ListChecks,
	type LucideIcon,
} from 'lucide-react';
import type { Theme } from '../../types';
import { CornerCountBadge } from '../ui/CornerCountBadge';
import { ShortcutHint } from '../ui/ShortcutHint';
import { useSettingsStore } from '../../stores/settingsStore';
import { useModalStore } from '../../stores/modalStore';
import { useThroughputGaugeStore } from '../../stores/throughputGaugeStore';
import { useCrewStore } from '../../stores/crewStore';
import { useOmpWorkbenchStore } from '../../stores/ompWorkbenchStore';
import { selectWaitingAgentModals, useAgentModalStore } from '../../stores/agentModalStore';
import { useSessionStore } from '../../stores/sessionStore';
import { useWindowContextOptional } from '../../contexts/WindowContext';
import { buildMaestroUrl } from '../../utils/buildMaestroUrl';
import { openUiSurface } from '../../utils/openUiSurface';
import { canUseSketchBook } from '../../utils/sketchBookAvailability';
import { newSketchBookInActiveAgent } from '../../services/sketchTabs';
import { openUrl } from '../../utils/openUrl';
import { isWebDesktop } from '../../utils/runtimeContext';
import { scopeSessionsToOwningWindow } from '../../utils/windowTargets';
import { canOpenComputerHistory } from '../../utils/computerHistoryAvailability';
import { currentWebLoginUser, signOutWebLogin } from '../../services/webLoginSession';
import { collectDraftMessages } from '../../services/draftMessages';
import { openPromptLinks, promptLinksAvailable } from '../../services/promptLinks';
import { usePhoneLayout } from '../../hooks/ui/useViewportBreakpoint';

/** Stable fallback so the selector never hands React a fresh array. */
const NO_QUICK_CHAT_HOTKEY: string[] = [];

interface HamburgerMenuContentProps {
	theme: Theme;
	onNewAgentSession?: () => void;
	openWizard?: () => void;
	startTour?: () => void;
	setMenuOpen: (open: boolean) => void;
}
/** One clickable row of the menu: icon, label, description, and a trailing hint. */
interface MenuRowProps {
	theme: Theme;
	icon: LucideIcon;
	label: string;
	description: ReactNode;
	onSelect: () => void;
	/** Chord shown at the right edge. Empty or absent renders nothing. */
	shortcut?: string[];
	/** Replaces the shortcut hint (an external-link glyph, for instance). */
	trailing?: ReactNode;
	/** Small marker drawn right after the label (a pending-work dot). */
	badge?: ReactNode;
	/** Count drawn on the icon's corner (`<CornerCountBadge>`). */
	iconBadge?: ReactNode;
	testId?: string;
}

function MenuRow({
	theme,
	icon: Icon,
	label,
	description,
	onSelect,
	shortcut,
	trailing,
	badge,
	iconBadge,
	testId,
}: MenuRowProps) {
	const labelText = (
		<div className="text-sm font-medium" style={{ color: theme.colors.textMain }}>
			{label}
		</div>
	);
	return (
		<button
			data-testid={testId}
			onClick={onSelect}
			className="card-button w-full flex items-center gap-3 px-3 py-2.5 rounded-md hover:bg-white/10 transition-colors text-left"
		>
			<span className="relative">
				<Icon className="w-5 h-5" style={{ color: theme.colors.accent }} />
				{iconBadge}
			</span>
			<div className="flex-1">
				{badge ? (
					<div className="flex items-center gap-1.5">
						{labelText}
						{badge}
					</div>
				) : (
					labelText
				)}
				<div className="text-xs" style={{ color: theme.colors.textDim }}>
					{description}
				</div>
			</div>
			{trailing ??
				(shortcut && shortcut.length > 0 && (
					<ShortcutHint theme={theme} keys={shortcut} size="md" />
				))}
		</button>
	);
}

type FeatureEntry = Omit<MenuRowProps, 'theme'>;

/**
 * The feature section fills in from whichever Encore Features (plugins) are
 * on, so its order is not hand-kept: entries sort by label at render.
 */
export function sortFeatureEntries<T extends { label: string }>(entries: T[]): T[] {
	return [...entries].sort((a, b) =>
		a.label.localeCompare(b.label, undefined, { sensitivity: 'base' })
	);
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
	const quickChatHotkey =
		useSettingsStore((s) => s.quickChatSettings?.hotkey) ?? NO_QUICK_CHAT_HOTKEY;
	// A phone has no keyboard and no room for a guided tour's anchored
	// callouts, so the two entries that exist only for those are not offered.
	// (The chord badges beside every other row are hidden by CSS via
	// data-shortcut-hint.)
	const phone = usePhoneLayout();
	// Only a browser that actually signed in has somewhere to sign out to. On
	// the desktop there is no session and no login page, so the row is absent
	// rather than disabled. The cookie outlives the feature, so the row also
	// needs the Encore flag: with Web Login off there is no session to end.
	const webLoginEnabled = useSettingsStore((s) => s.encoreFeatures.webLogin === true);
	const crewActiveTaskCount = useCrewStore((s) => s.status?.activeTaskCount ?? 0);
	const crewEngagedCount = useCrewStore((s) => s.status?.engagedPersonaCount ?? 0);
	// The same drafts the Draft Messages review lists, so the row never opens an
	// empty review and its count never disagrees with the review's header.
	const ownsSession = useWindowContextOptional()?.ownsSession;
	const waitingAgentModalCount = useAgentModalStore((s) => selectWaitingAgentModals(s).length);
	const draftCount = useSessionStore(
		(s) => collectDraftMessages(scopeSessionsToOwningWindow(s.sessions, ownsSession)).length
	);
	const webLoginUser = isWebDesktop() && webLoginEnabled ? currentWebLoginUser() : null;
	const openModal = useModalStore.getState().openModal;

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

	/** Run a menu action, then close the menu. */
	const select = (action: () => void) => () => {
		action();
		setMenuOpen(false);
	};
	const externalLink = <ExternalLink className="w-4 h-4" style={{ color: theme.colors.textDim }} />;

	const features: FeatureEntry[] = [];
	if (canOpenComputerHistory(encoreFeatures)) {
		features.push({
			icon: ScanEye,
			label: 'Computer History',
			description: 'What you saw and typed across apps',
			onSelect: select(() => openModal('computerHistory')),
			shortcut: shortcuts.computerHistory?.keys,
		});
	}
	if (encoreFeatures.concerto) {
		features.push({
			icon: Music2,
			label: 'Concerto',
			description: 'Agent-composed interactive views',
			onSelect: select(() => openModal('concertoStage')),
			shortcut: shortcuts.toggleConcerto?.keys,
		});
	}
	if (encoreFeatures.crew) {
		features.push({
			icon: Compass,
			label: 'Crew HQ',
			description:
				crewActiveTaskCount > 0
					? `${crewEngagedCount} engaged · ${crewActiveTaskCount} active`
					: 'Live FlashMob stage, UML & dossiers',
			onSelect: select(() => openModal('crewHq')),
			shortcut: shortcuts.openCrew?.keys,
			testId: 'hamburger-crew-hq',
		});
	}
	if (encoreFeatures.directorNotes) {
		features.push({
			icon: ScrollText,
			label: "Director's Notes",
			description: 'Unified history & AI synopsis',
			onSelect: select(() => openModal('directorNotes')),
			shortcut: shortcuts.directorNotes?.keys,
		});
	}
	if (encoreFeatures.maestroCue) {
		features.push({
			icon: Zap,
			label: 'Maestro Cue',
			description: 'Event-driven automation',
			onSelect: select(() => openModal('cueModal')),
			shortcut: shortcuts.openCue?.keys,
			badge:
				pendingCueEscalations > 0 ? (
					<span
						className="w-2 h-2 rounded-full shrink-0"
						style={{ backgroundColor: theme.colors.warning }}
						aria-label={`${pendingCueEscalations} pending Cue escalations`}
						data-testid="hamburger-cue-escalation-dot"
					/>
				) : undefined,
		});
	}
	if (encoreFeatures.symphony) {
		features.push({
			icon: Music,
			label: 'Maestro Symphony',
			description: 'Contribute to open source',
			onSelect: select(() => openModal('symphony')),
			shortcut: shortcuts.openSymphony?.keys,
		});
	}
	if (encoreFeatures.pianola) {
		features.push({
			icon: Music,
			label: 'Pianola',
			description: 'Autonomous manager',
			onSelect: select(() => openModal('pianolaModal')),
		});
	}
	if (promptLinksAvailable(encoreFeatures.promptLinks)) {
		features.push({
			icon: Link2,
			label: 'Prompt Links',
			description: 'Links that send a prompt to an agent',
			onSelect: select(() => openPromptLinks()),
			shortcut: shortcuts.openPromptLinks?.keys,
		});
	}
	// Quick Chat is its own window, which only the Electron app has.
	if (encoreFeatures.quickChat !== false && !isWebDesktop()) {
		features.push({
			icon: MessageCircle,
			label: 'Quick Chat',
			description: 'Floating chat with one agent',
			onSelect: select(() => void window.maestro.quickChat.window('show')),
			shortcut: quickChatHotkey,
		});
	}
	if (encoreFeatures.ompWorkbench) {
		const omp = useOmpWorkbenchStore.getState;
		features.push(
			{
				icon: Terminal,
				label: 'Background Jobs & Workers',
				description: 'Inspect running jobs and delegated subagents',
				onSelect: select(() => omp().setBgJobsOpen(true)),
				shortcut: shortcuts.ompBackgroundJobs?.keys,
			},
			{
				icon: Layers,
				label: 'Roles, Modes & Agents',
				description: 'Switch roles, effort, or launch custom specialist agents',
				onSelect: select(() => omp().setStackPopoverOpen(true)),
				shortcut: shortcuts.ompStackSwitcher?.keys,
			},
			{
				icon: Network,
				label: 'Session Tree',
				description: 'Navigate branches or fork a warm session',
				onSelect: select(() => omp().setTreeModalOpen(true)),
				shortcut: shortcuts.ompSessionTree?.keys,
			},
			{
				icon: Sparkles,
				label: 'New Scratchpad Thread',
				description: 'Fuzzy folder picker for an ad-hoc thread',
				onSelect: select(() => omp().setScratchpadLauncherOpen(true)),
				shortcut: shortcuts.newScratchpadThread?.keys,
			}
		);
	}
	if (canUseSketchBook(encoreFeatures)) {
		features.push(
			{
				icon: PenTool,
				label: 'New Sketch Book',
				description: 'Excalidraw canvas for the active agent',
				onSelect: select(() => void newSketchBookInActiveAgent()),
				shortcut: shortcuts.newSketchBook?.keys,
			},
			{
				icon: BookOpen,
				label: 'Sketch Books',
				description: 'Search, reopen, rename, or delete every sketch',
				onSelect: select(() => openModal('sketchBooks')),
				shortcut: shortcuts.showSketchBooks?.keys,
			}
		);
	}
	if (encoreFeatures.dataview) {
		features.push({
			icon: ListChecks,
			label: 'Tasks',
			description: "Every task in this agent's vault",
			onSelect: select(() => openModal('taskBrowser')),
			shortcut: shortcuts.taskBrowser?.keys,
		});
	}
	if (encoreFeatures.throughputGauge) {
		features.push({
			icon: Gauge,
			label: 'Throughput Gauge',
			description: 'Live tokens per second',
			onSelect: select(() => useThroughputGaugeStore.getState().toggle()),
			shortcut: shortcuts.toggleThroughputGauge?.keys,
		});
	}
	if (encoreFeatures.usageStats) {
		features.push({
			icon: BarChart3,
			label: 'Usage Dashboard',
			description: 'View usage analytics',
			onSelect: select(() => openModal('usageDashboard')),
			shortcut: shortcuts.usageDashboard?.keys,
		});
	}

	const divider = <div className="my-1 border-t" style={{ borderColor: theme.colors.border }} />;

	return (
		<div className="p-1">
			{onNewAgentSession && (
				<MenuRow
					theme={theme}
					icon={Plus}
					label="New Agent"
					description="Create a new agent session"
					onSelect={select(onNewAgentSession)}
					shortcut={shortcuts.newInstance?.keys}
				/>
			)}
			{openWizard && (
				<MenuRow
					theme={theme}
					icon={Wand2}
					label="New Agent Wizard"
					description="Get started with AI"
					onSelect={select(openWizard)}
					shortcut={shortcuts.openWizard?.keys}
				/>
			)}
			<MenuRow
				theme={theme}
				icon={Command}
				label="Command Palette"
				description="Quick actions and navigation"
				onSelect={select(() => openModal('quickAction', { initialMode: 'main' }))}
				shortcut={shortcuts.quickAction?.keys}
			/>
			{notificationCenterEnabled && (
				<MenuRow
					theme={theme}
					icon={Bell}
					label="Notification Center"
					description="Unread notifications and history"
					onSelect={select(() => openUiSurface({ surface: 'notification-center' }))}
					shortcut={shortcuts.openNotificationCenter?.keys}
				/>
			)}
			{waitingAgentModalCount > 0 && (
				<MenuRow
					theme={theme}
					icon={Bot}
					label="Agent Modals"
					description="Reports and forms from your agents"
					onSelect={select(() => openUiSurface({ surface: 'agent-modals' }))}
					shortcut={shortcuts.agentModals?.keys}
					iconBadge={
						<CornerCountBadge
							count={waitingAgentModalCount}
							theme={theme}
							ariaLabel={`${waitingAgentModalCount} waiting`}
							data-testid="hamburger-agent-modal-count"
						/>
					}
				/>
			)}
			{draftCount > 0 && (
				<MenuRow
					theme={theme}
					icon={PencilLine}
					label="Draft Messages"
					description="Review and send unsent drafts"
					onSelect={select(() => openUiSurface({ surface: 'draft-messages' }))}
					shortcut={shortcuts.sendAllDrafts?.keys}
					iconBadge={
						<CornerCountBadge
							count={draftCount}
							theme={theme}
							ariaLabel={`${draftCount} unsent ${draftCount === 1 ? 'draft' : 'drafts'}`}
							data-testid="hamburger-draft-count"
						/>
					}
				/>
			)}
			{!phone && (
				<MenuRow
					theme={theme}
					icon={Keyboard}
					label="Keyboard Shortcuts"
					description="View all available shortcuts"
					onSelect={select(() => openModal('shortcutsHelp'))}
					shortcut={shortcuts.help?.keys}
				/>
			)}
			<MenuRow
				theme={theme}
				icon={Cpu}
				label="Process Monitor"
				description="View running processes"
				onSelect={select(() => openModal('processMonitor'))}
				shortcut={shortcuts.processMonitor?.keys}
			/>
			<MenuRow
				theme={theme}
				icon={ScanSearch}
				label="Search"
				description="Search every agent's conversations"
				onSelect={select(() => openModal('recall'))}
				shortcut={shortcuts.recall?.keys}
			/>
			<MenuRow
				theme={theme}
				icon={Settings}
				label="Settings"
				description="Configure preferences"
				onSelect={select(() => openModal('settings'))}
				shortcut={shortcuts.settings?.keys}
			/>
			{!isWebDesktop() && (
				<MenuRow
					theme={theme}
					icon={KeyRound}
					label="Sign in Everywhere"
					description="Provider logins on your SSH hosts"
					onSelect={select(() => openUiSurface({ surface: 'sign-in-everywhere' }))}
					shortcut={shortcuts.signInEverywhere?.keys}
				/>
			)}
			<MenuRow
				theme={theme}
				icon={ScrollText}
				label="System Logs"
				description="View application logs"
				onSelect={select(() => openModal('logViewer'))}
				shortcut={shortcuts.systemLogs?.keys}
			/>
			{features.length > 0 && divider}
			{sortFeatureEntries(features).map((entry) => (
				<MenuRow key={entry.label} theme={theme} {...entry} />
			))}
			{divider}
			<MenuRow
				theme={theme}
				icon={Globe}
				label="Maestro Website"
				description="Visit runmaestro.ai"
				onSelect={select(() => openUrl(buildMaestroUrl('https://runmaestro.ai')))}
				trailing={externalLink}
			/>
			<MenuRow
				theme={theme}
				icon={BookOpen}
				label="Documentation"
				description="See usage docs on docs.runmaestro.ai"
				onSelect={select(() => openUrl(buildMaestroUrl('https://docs.runmaestro.ai')))}
				trailing={externalLink}
			/>
			{/* Check for Updates assumes the user is running the Electron binary
			    directly - it would dump a misleading dialog when the renderer is
			    served through the web-desktop bridge. Hide it in that context. */}
			{!isWebDesktop() && (
				<MenuRow
					theme={theme}
					icon={Download}
					label="Check for Updates or Rollback"
					description="Get the latest version, or go back to an earlier one"
					onSelect={select(() => openModal('updateCheck'))}
				/>
			)}
			<MenuRow
				theme={theme}
				icon={Lightbulb}
				label="Did You Know?"
				description="Discover a Maestro feature"
				onSelect={select(() => openUiSurface({ surface: 'did-you-know' }))}
				shortcut={shortcuts.didYouKnow?.keys}
			/>
			{startTour && !phone && (
				<MenuRow
					theme={theme}
					icon={Compass}
					label="Introductory Tour"
					description="Learn how to use Maestro"
					onSelect={select(startTour)}
				/>
			)}
			<MenuRow
				theme={theme}
				icon={Info}
				label="About Maestro"
				description="Version, Credits, Stats"
				onSelect={select(() => openModal('about'))}
			/>
			{webLoginUser && (
				<MenuRow
					theme={theme}
					icon={LogOut}
					label={`Sign out (${webLoginUser.displayName})`}
					description="End this browser's Web Login session"
					onSelect={() => {
						setMenuOpen(false);
						void signOutWebLogin();
					}}
					testId="hamburger-sign-out"
				/>
			)}
		</div>
	);
}
