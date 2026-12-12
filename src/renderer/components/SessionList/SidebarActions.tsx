import { memo, useEffect, useRef } from 'react';
import { PanelLeftClose, PanelLeftOpen, Bell, Bot, Compass, MessageSquarePlus } from 'lucide-react';
import type { Theme, Shortcut } from '../../types';
import { formatShortcutKeys } from '../../utils/shortcutFormatter';
import { useFeedbackDraftStore } from '../../stores/feedbackDraftStore';
import { useSettingsStore } from '../../stores/settingsStore';
import { getModalActions } from '../../stores/modalStore';
import { useCrewStore } from '../../stores/crewStore';
import { useUIStore } from '../../stores/uiStore';
import { PluginUiItemsSlot } from '../plugins/PluginUiItemsSlot';
import { CornerDot } from '../ui/CornerDot';
import { CrewWatchdogBadge } from '../Crew/CrewWatchdogBadge';

interface SidebarActionsProps {
	theme: Theme;
	leftSidebarOpen: boolean;
	hasNoSessions: boolean;
	shortcuts: Record<string, Shortcut>;
	showUnreadAgentsOnly: boolean;
	hasUnreadAgents: boolean;
	sidebarWidth: number;
	addNewSession: () => void;
	openFeedback?: () => void;
	toggleShowUnreadAgentsOnly: () => void;
}

export const SidebarActions = memo(function SidebarActions({
	theme,
	leftSidebarOpen,
	hasNoSessions,
	shortcuts,
	showUnreadAgentsOnly,
	hasUnreadAgents,
	sidebarWidth,
	addNewSession,
	openFeedback,
	toggleShowUnreadAgentsOnly,
}: SidebarActionsProps) {
	const compact = sidebarWidth < 320;
	const feedbackMinimized = useFeedbackDraftStore((s) => s.isMinimized);
	const crewEnabled = useSettingsStore((s) => s.encoreFeatures.crew === true);
	const colorBlindMode = useSettingsStore((s) => s.colorBlindMode);
	const crewSettingsLoaded = useCrewStore((s) => s.settings !== null);
	const crewShowFooterChip = useCrewStore((s) => s.settings?.showLiveStatusBarChip ?? true);
	const crewActiveTaskCount = useCrewStore((s) => s.status?.activeTaskCount ?? 0);
	const crewHasBlockedTask = useCrewStore((s) =>
		s.tasks.some((t) => t.status === 'blocked' || t.status === 'failed')
	);
	const crewMeterSnapshot = useCrewStore((s) => s.meterSnapshot);
	const crewStartupBootstrappedRef = useRef(false);

	useEffect(() => {
		if (!crewEnabled) {
			crewStartupBootstrappedRef.current = false;
			return;
		}
		if (crewSettingsLoaded || crewStartupBootstrappedRef.current) return;
		crewStartupBootstrappedRef.current = true;
		void (async () => {
			const store = useCrewStore.getState();
			await store.loadSettings();
			const latest = useCrewStore.getState();
			if (latest.settings?.showLiveStatusBarChip === false) return;
			void latest.loadStatus();
			void latest.loadMeter();
		})();
	}, [crewEnabled, crewSettingsLoaded]);
	const crewShortcutLabel = shortcuts.openCrew?.keys?.length
		? ` (${formatShortcutKeys(shortcuts.openCrew.keys)})`
		: '';
	const setLeftSidebarOpen = useUIStore((s) => s.setLeftSidebarOpen);
	const toggleSidebarShortcutLabel = shortcuts.toggleSidebar?.keys?.length
		? ` (${formatShortcutKeys(shortcuts.toggleSidebar.keys)})`
		: '';
	const filterUnreadAgentsShortcutLabel = shortcuts.filterUnreadAgents?.keys?.length
		? ` (${formatShortcutKeys(shortcuts.filterUnreadAgents.keys)})`
		: '';

	return (
		<div
			className="p-2 border-t flex gap-2 items-center shrink-0"
			// Styling hooks only (studio.css), like `data-new-agent-button` below.
			data-panel-footer
			style={{ borderColor: theme.colors.border }}
		>
			<PluginUiItemsSlot surface="sidebar" />
			<button
				type="button"
				disabled={hasNoSessions && leftSidebarOpen}
				onClick={() => setLeftSidebarOpen(!leftSidebarOpen)}
				data-sidebar-collapse-btn
				className={`flex items-center justify-center p-2 rounded transition-colors w-8 h-8 shrink-0 ${hasNoSessions && leftSidebarOpen ? 'opacity-20 cursor-not-allowed' : 'hover:bg-white/5'}`}
				title={
					hasNoSessions && leftSidebarOpen
						? 'Add an agent first to collapse sidebar'
						: `${leftSidebarOpen ? 'Collapse' : 'Expand'} Sidebar${toggleSidebarShortcutLabel}`
				}
			>
				{/* The indicator is a two-state toggle: the icon flips to signal the
				    next action. Open shows "close" (collapse to the 64px strip);
				    the collapsed strip shows "open" (expand back out). */}
				{leftSidebarOpen ? (
					<PanelLeftClose className="w-4 h-4 opacity-50" />
				) : (
					<PanelLeftOpen className="w-4 h-4 opacity-50" />
				)}
			</button>

			{leftSidebarOpen && (
				<div
					className="flex-1 grid gap-2"
					style={{ gridTemplateColumns: 'repeat(2, minmax(0, 1fr))' }}
				>
					<button
						type="button"
						onClick={addNewSession}
						className="flex items-center justify-center gap-2 py-2 rounded text-xs font-bold transition-colors hover:opacity-90 whitespace-nowrap overflow-hidden"
						data-new-agent-button
						style={{ backgroundColor: theme.colors.accent, color: theme.colors.accentForeground }}
					>
						{!compact && <Bot className="w-3 h-3 shrink-0" />} New Agent
					</button>

					<div className="relative">
						<button
							type="button"
							onClick={openFeedback}
							disabled={!openFeedback}
							data-feedback-button="true"
							className="w-full flex items-center justify-center gap-2 py-2 rounded text-xs font-bold transition-colors hover:opacity-90 disabled:opacity-50 disabled:cursor-not-allowed whitespace-nowrap overflow-hidden"
							style={{
								backgroundColor: theme.colors.accent,
								color: theme.colors.accentForeground,
							}}
							title={feedbackMinimized ? 'Resume feedback draft' : 'Send product feedback'}
						>
							{!compact && <MessageSquarePlus className="w-3 h-3 shrink-0" />} Feedback
						</button>
						{feedbackMinimized && (
							<CornerDot
								color="#ef4444"
								size="md"
								ringColor={theme.colors.bgSidebar}
								title="Feedback draft in progress"
							/>
						)}
					</div>
				</div>
			)}

			{/* Optional live-dot Crew HQ footer trigger + compact Watchdog pill (Encore: crew) */}
			{leftSidebarOpen && crewEnabled && crewShowFooterChip && (
				<div className="flex items-center gap-1 shrink-0">
					{crewMeterSnapshot && (
						<CrewWatchdogBadge
							theme={theme}
							colorBlindMode={colorBlindMode}
							meters={crewMeterSnapshot.meters}
							alerts={crewMeterSnapshot.alerts}
							compact
							onInspect={() => {
								useCrewStore.getState().setActiveTab('stage');
								getModalActions().setCrewHqOpen(true);
							}}
						/>
					)}
					<button
						type="button"
						onClick={() => getModalActions().setCrewHqOpen(true)}
						data-testid="sidebar-footer-crew-trigger"
						className="relative flex items-center justify-center p-2 rounded transition-colors w-8 h-8 shrink-0 hover:bg-white/5"
						style={{ color: theme.colors.textDim }}
						title={
							crewActiveTaskCount > 0
								? `Crew HQ (${crewActiveTaskCount} active)${crewShortcutLabel}`
								: `Open Crew HQ${crewShortcutLabel}`
						}
						aria-label="Open Crew HQ"
					>
						<Compass className="w-4 h-4" />
						{crewActiveTaskCount > 0 && (
							<CornerDot
								color={crewHasBlockedTask ? theme.colors.error : theme.colors.warning}
								size="md"
								ringColor={theme.colors.bgSidebar}
								title={crewHasBlockedTask ? 'Crew task blocked' : 'Crew FlashMob running'}
							/>
						)}
					</button>
				</div>
			)}

			{/* Unread agents filter toggle */}
			{leftSidebarOpen && (
				<button
					type="button"
					onClick={toggleShowUnreadAgentsOnly}
					className="relative flex items-center justify-center p-2 rounded transition-colors w-8 h-8 shrink-0 hover:bg-white/5"
					style={{
						color: showUnreadAgentsOnly ? theme.colors.accentForeground : undefined,
						backgroundColor: showUnreadAgentsOnly ? theme.colors.accent : undefined,
					}}
					title={
						showUnreadAgentsOnly
							? `Showing unread agents only${filterUnreadAgentsShortcutLabel}`
							: `Filter unread agents${filterUnreadAgentsShortcutLabel}`
					}
				>
					<Bell className="w-4 h-4" />
					{hasUnreadAgents && <CornerDot color={theme.colors.error} size="md" />}
				</button>
			)}
		</div>
	);
});
