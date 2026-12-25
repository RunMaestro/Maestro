import {
	buildMaestroUrl,
	MAESTRO_DISCORD_URL,
	MAESTRO_DOCS_URL,
	MAESTRO_PRIVACY_URL,
	MAESTRO_SWAG_URL,
	MAESTRO_WEBSITE_URL,
} from '../../../utils/buildMaestroUrl';
import type { NotifyToastInput } from '../../../stores/notificationStore';
import type { NotifyCenterFlashOptions } from '../../../stores/centerFlashStore';
import { describeAppUptime } from '../../../../shared/appUptime';
import { captureException } from '../../../utils/sentry';
import type { SettingsTab } from '../../../types';
import type { QuickAction } from '../types';

interface FeedbackDraftActions {
	isMinimized: boolean;
	setMinimized: (minimized: boolean) => void;
}

interface BuildSupportCommandsArgs {
	setQuickActionOpen: (open: boolean) => void;
	setSettingsModalOpen: (open: boolean) => void;
	setSettingsTab: (tab: SettingsTab) => void;
	setShortcutsHelpOpen: (open: boolean) => void;
	setAboutModalOpen: (open: boolean) => void;
	onOpenDidYouKnow: () => void;
	onOpenLeaderboardRegistration: () => void;
	isLeaderboardRegistered: boolean;
	setFeedbackModalOpen: (open: boolean) => void;
	setLogViewerOpen: (open: boolean) => void;
	setProcessMonitorOpen: (open: boolean) => void;
	setUpdateCheckModalOpen?: (open: boolean) => void;
	restartMode?: 'update' | 'relaunch' | null;
	restartCommitted?: boolean;
	onToggleRestartWhenIdle?: () => void;
	setDebugPackageModalOpen?: (open: boolean) => void;
	startTour?: () => void;
	getFeedbackDraft: () => FeedbackDraftActions;
	createDebugPackage: () => Promise<{
		success?: boolean;
		path?: string;
		error?: string;
		cancelled?: boolean;
	}>;
	notifyToast: (args: NotifyToastInput) => void;
	notifyCenterFlash: (opts: NotifyCenterFlashOptions) => void;
	/** When the app started (ms); `undefined` until main answers, which hides the uptime row. */
	appStartedAt?: number;
	openUrl: (url: string) => void;
	toggleDevtools: () => void;
	shortcuts: {
		settings?: QuickAction['shortcut'];
		help?: QuickAction['shortcut'];
		systemLogs?: QuickAction['shortcut'];
		processMonitor?: QuickAction['shortcut'];
		openThemeSettings?: QuickAction['shortcut'];
		openLeaderboard?: QuickAction['shortcut'];
		didYouKnow?: QuickAction['shortcut'];
	};
}

export function buildSupportCommands({
	setQuickActionOpen,
	setSettingsModalOpen,
	setSettingsTab,
	setShortcutsHelpOpen,
	setAboutModalOpen,
	onOpenDidYouKnow,
	onOpenLeaderboardRegistration,
	isLeaderboardRegistered,
	setFeedbackModalOpen,
	setLogViewerOpen,
	setProcessMonitorOpen,
	setUpdateCheckModalOpen,
	restartMode,
	restartCommitted,
	onToggleRestartWhenIdle,
	setDebugPackageModalOpen,
	startTour,
	getFeedbackDraft,
	createDebugPackage,
	notifyToast,
	notifyCenterFlash,
	appStartedAt,
	openUrl,
	toggleDevtools,
	shortcuts,
}: BuildSupportCommandsArgs): QuickAction[] {
	// The palette matches labels only, so the answer rides in the subtext: typing
	// "uptime" shows it without running anything.
	const uptime = appStartedAt === undefined ? null : describeAppUptime(appStartedAt);
	const commands: QuickAction[] = [
		{
			id: 'settings',
			label: 'Settings',
			shortcut: shortcuts.settings,
			action: () => {
				setSettingsModalOpen(true);
				setQuickActionOpen(false);
			},
		},
		{
			id: 'theme',
			label: 'Change Theme',
			shortcut: shortcuts.openThemeSettings,
			action: () => {
				setSettingsModalOpen(true);
				setSettingsTab('theme');
				setQuickActionOpen(false);
			},
		},
		{
			id: 'configureEnvVars',
			label: 'Configure Global Environment Variables',
			action: () => {
				setSettingsModalOpen(true);
				setSettingsTab('general');
				setQuickActionOpen(false);
			},
		},
		{
			id: 'openLocalModelsSettings',
			label: 'Open Models Settings',
			subtext: 'Library, sources, System One and Two, and the gateway',
			action: () => {
				setSettingsModalOpen(true);
				setSettingsTab('models');
				setQuickActionOpen(false);
			},
		},
		{
			id: 'shortcuts',
			label: 'View Shortcuts',
			shortcut: shortcuts.help,
			action: () => {
				setShortcutsHelpOpen(true);
				setQuickActionOpen(false);
			},
		},
		{
			id: 'logs',
			label: 'View System Logs',
			shortcut: shortcuts.systemLogs,
			action: () => {
				setLogViewerOpen(true);
				setQuickActionOpen(false);
			},
		},
		{
			id: 'processes',
			label: 'View System Processes',
			shortcut: shortcuts.processMonitor,
			action: () => {
				setProcessMonitorOpen(true);
				setQuickActionOpen(false);
			},
		},
		{
			id: 'devtools',
			label: 'Toggle JavaScript Console',
			action: () => {
				toggleDevtools();
				setQuickActionOpen(false);
			},
		},
		{
			id: 'about',
			label: 'About Maestro',
			action: () => {
				setAboutModalOpen(true);
				setQuickActionOpen(false);
			},
		},
		...(uptime
			? [
					{
						id: 'appUptime',
						label: 'Show Maestro Uptime',
						subtext: `Up ${uptime.duration}, since ${uptime.since}`,
						action: () => {
							notifyCenterFlash({
								message: `Maestro up ${uptime.duration}`,
								detail: `Since ${uptime.since}`,
								duration: 3000,
							});
							setQuickActionOpen(false);
						},
					},
				]
			: []),
		{
			id: 'didYouKnow',
			label: 'Did You Know?',
			subtext: 'Show a Maestro feature tip',
			shortcut: shortcuts.didYouKnow,
			action: () => {
				onOpenDidYouKnow();
				setQuickActionOpen(false);
			},
		},
		{
			id: 'leaderboard',
			label: isLeaderboardRegistered ? 'Leaderboard Registration' : 'Join Leaderboard',
			shortcut: shortcuts.openLeaderboard,
			subtext: isLeaderboardRegistered
				? 'Update your global runmaestro.ai leaderboard profile'
				: 'Register for the global runmaestro.ai leaderboard',
			action: () => {
				onOpenLeaderboardRegistration();
				setQuickActionOpen(false);
			},
		},
		{
			id: 'feedback',
			label: 'Send Feedback',
			subtext: 'Report a bug or suggest a feature via GitHub',
			action: () => {
				const draft = getFeedbackDraft();
				if (draft.isMinimized) {
					draft.setMinimized(false);
				} else {
					setFeedbackModalOpen(true);
				}
				setQuickActionOpen(false);
			},
		},
		{
			id: 'website',
			label: 'Maestro Website',
			subtext: 'Open the Maestro website',
			action: () => {
				openUrl(buildMaestroUrl(MAESTRO_WEBSITE_URL));
				setQuickActionOpen(false);
			},
		},
		{
			id: 'docs',
			label: 'Documentation and User Guide',
			subtext: 'Open the Maestro documentation',
			action: () => {
				openUrl(buildMaestroUrl(MAESTRO_DOCS_URL));
				setQuickActionOpen(false);
			},
		},
		{
			id: 'discord',
			label: 'Join Discord',
			subtext: 'Join the Maestro community',
			action: () => {
				openUrl(buildMaestroUrl(MAESTRO_DISCORD_URL));
				setQuickActionOpen(false);
			},
		},
		{
			id: 'swag',
			label: 'Swag Shop',
			subtext: 'Maestro gear, sold at cost',
			action: () => {
				openUrl(buildMaestroUrl(MAESTRO_SWAG_URL));
				setQuickActionOpen(false);
			},
		},
		{
			id: 'privacy',
			label: 'Privacy Policy',
			subtext: 'What Maestro sends off your machine, and how to turn it off',
			action: () => {
				openUrl(buildMaestroUrl(MAESTRO_PRIVACY_URL));
				setQuickActionOpen(false);
			},
		},
		{
			id: 'createDebugPackage',
			label: 'Create Debug Package',
			subtext: 'Generate a support bundle for bug reporting',
			action: () => {
				setQuickActionOpen(false);
				if (setDebugPackageModalOpen) {
					setDebugPackageModalOpen(true);
					return;
				}
				notifyToast({
					type: 'info',
					title: 'Debug Package',
					message: 'Creating debug package...',
				});
				createDebugPackage()
					.then((result) => {
						if (result.success && result.path) {
							notifyToast({
								type: 'success',
								title: 'Debug Package Created',
								message: `Saved to ${result.path}`,
							});
						} else if (!result.cancelled && result.error !== 'Cancelled by user') {
							notifyToast({
								type: 'error',
								title: 'Debug Package Failed',
								message: result.error || 'Unknown error',
							});
						}
					})
					.catch((error) => {
						notifyToast({
							type: 'error',
							title: 'Debug Package Failed',
							message: error instanceof Error ? error.message : 'Unknown error',
						});
						captureException(error);
						throw error;
					});
			},
		},
	];

	if (startTour) {
		commands.push({
			id: 'tour',
			label: 'Start Introductory Tour',
			subtext: 'Take a guided tour of the interface',
			action: () => {
				startTour();
				setQuickActionOpen(false);
			},
		});
	}

	if (setUpdateCheckModalOpen) {
		commands.push({
			id: 'updateCheck',
			label: 'Check for Updates or Rollback',
			subtext: 'Install the latest version, or roll back to an earlier release',
			action: () => {
				setUpdateCheckModalOpen(true);
				setQuickActionOpen(false);
			},
		});
	}

	if (onToggleRestartWhenIdle && !restartCommitted) {
		const isPending = Boolean(restartMode);
		commands.push({
			id: 'restartWhenIdle',
			label: isPending ? 'Cancel Pending Restart' : 'Restart Maestro When Idle',
			subtext:
				restartMode === 'update'
					? 'Cancel the scheduled restart to install the downloaded update'
					: restartMode === 'relaunch'
						? 'Cancel the scheduled restart into the installed build'
						: 'Relaunch into the installed build when safe; long Auto Runs resume',
			action: () => {
				onToggleRestartWhenIdle();
				setQuickActionOpen(false);
			},
		});
	}

	return commands;
}
