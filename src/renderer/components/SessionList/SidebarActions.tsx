import { lazy, memo, Suspense, type ReactNode } from 'react';
import { PanelLeftClose, PanelLeftOpen, Bell, FolderPlus, MessageSquarePlus } from 'lucide-react';
import type { Theme, Shortcut } from '../../types';
import { formatShortcutKeys } from '../../utils/shortcutFormatter';
import { useFeedbackDraftStore } from '../../stores/feedbackDraftStore';
import { selectStudioEnabled, useSettingsStore } from '../../stores/settingsStore';
import { useUIStore } from '../../stores/uiStore';
import { PluginUiItemsSlot } from '../plugins/PluginUiItemsSlot';
import { CornerDot } from '../ui/CornerDot';
import { VoiceDockButton } from '../ACappella/VoiceDock';
import { BusyWand } from './BusyWand';

const LazyCrewSidebarFooterSlot = lazy(() =>
	import('../Crew/CrewWatchdogBadge').then((m) => ({ default: m.CrewSidebarFooterSlot }))
);

interface SidebarActionsProps {
	theme: Theme;
	leftSidebarOpen: boolean;
	hasNoSessions: boolean;
	shortcuts: Record<string, Shortcut>;
	showUnreadAgentsOnly: boolean;
	hasUnreadAgents: boolean;
	addNewSession?: () => void;
	createNewGroup?: () => void;
	openFeedback?: () => void;
	onSwitchAgent?: () => void;
	isAnyBusy?: boolean;
	profilingActive?: boolean;
	liveControl?: ReactNode;
	toggleShowUnreadAgentsOnly: () => void;
}

export const SidebarActions = memo(function SidebarActions({
	theme,
	leftSidebarOpen,
	hasNoSessions,
	shortcuts,
	showUnreadAgentsOnly,
	hasUnreadAgents,
	createNewGroup,
	openFeedback,
	onSwitchAgent,
	isAnyBusy = false,
	profilingActive = false,
	liveControl,
	toggleShowUnreadAgentsOnly,
}: SidebarActionsProps) {
	const feedbackMinimized = useFeedbackDraftStore((s) => s.isMinimized);
	const crewEnabled = useSettingsStore((s) => s.encoreFeatures.crew === true);
	const colorBlindMode = useSettingsStore((s) => s.colorBlindMode);
	const studio = useSettingsStore(selectStudioEnabled);
	const setLeftSidebarOpen = useUIStore((s) => s.setLeftSidebarOpen);
	const toggleSidebarShortcutLabel = shortcuts.toggleSidebar?.keys?.length
		? ` (${formatShortcutKeys(shortcuts.toggleSidebar.keys)})`
		: '';
	const filterUnreadAgentsShortcutLabel = shortcuts.filterUnreadAgents?.keys?.length
		? ` (${formatShortcutKeys(shortcuts.filterUnreadAgents.keys)})`
		: '';

	// Studio folds the bar from its header, filters beside Search and keeps Feedback
	// in the menu. What is left here is what a plugin or Crew adds, if anything.
	if (studio && leftSidebarOpen) {
		return (
			<div data-studio-sidebar-extras>
				<PluginUiItemsSlot surface="sidebar" />
				{crewEnabled && (
					<Suspense fallback={null}>
						<LazyCrewSidebarFooterSlot
							theme={theme}
							colorBlindMode={colorBlindMode}
							shortcuts={shortcuts}
						/>
					</Suspense>
				)}
			</div>
		);
	}

	return (
		<div
			className="p-2 border-t flex gap-1 items-center shrink-0"
			// Styling hooks only (studio.css).
			data-panel-footer
			style={{ borderColor: theme.colors.border }}
		>
			<PluginUiItemsSlot surface="sidebar" />
			<button
				type="button"
				disabled={hasNoSessions && leftSidebarOpen}
				onClick={() => setLeftSidebarOpen(!leftSidebarOpen)}
				data-sidebar-collapse-btn
				className={`flex items-center justify-center p-1.5 rounded transition-colors w-7 h-7 shrink-0 ${hasNoSessions && leftSidebarOpen ? 'opacity-20 cursor-not-allowed' : 'hover:bg-white/5'}`}
				title={
					hasNoSessions && leftSidebarOpen
						? 'Add an agent first to collapse sidebar'
						: `${leftSidebarOpen ? 'Collapse' : 'Expand'} Sidebar${toggleSidebarShortcutLabel}`
				}
			>
				{leftSidebarOpen ? (
					<PanelLeftClose className="w-4 h-4 opacity-50" />
				) : (
					<PanelLeftOpen className="w-4 h-4 opacity-50" />
				)}
			</button>

			{/* Global LIVE toggle */}
			{leftSidebarOpen && liveControl}

			{/* A Cappella's on/off switch. Renders nothing while voice is off. */}
			{leftSidebarOpen && <VoiceDockButton theme={theme} shortcuts={shortcuts} />}

			{leftSidebarOpen && <div className="flex-1" />}

			{/* Switch agent wand button (muted gray) */}
			{leftSidebarOpen && onSwitchAgent && (
				<button
					type="button"
					onClick={onSwitchAgent}
					disabled={hasNoSessions}
					className="flex items-center justify-center p-1.5 rounded transition-colors w-7 h-7 shrink-0 hover:bg-white/5 disabled:opacity-30 disabled:cursor-not-allowed"
					title="Switch agent"
					aria-label="Switch agent"
				>
					<BusyWand
						busy={isAnyBusy}
						profiling={profilingActive}
						sizeClass="w-4 h-4 opacity-60"
						color={theme.colors.textDim}
					/>
				</button>
			)}

			{/* Feedback icon button */}
			{leftSidebarOpen && (
				<div className="relative shrink-0">
					<button
						type="button"
						onClick={openFeedback}
						disabled={!openFeedback}
						data-feedback-button="true"
						aria-label={feedbackMinimized ? 'Resume feedback draft' : 'Send product feedback'}
						className="flex items-center justify-center p-1.5 rounded transition-colors w-7 h-7 shrink-0 hover:bg-white/5 disabled:opacity-40 disabled:cursor-not-allowed"
						title={feedbackMinimized ? 'Resume feedback draft' : 'Send product feedback'}
					>
						<MessageSquarePlus className="w-4 h-4 opacity-60" />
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
			)}

			{/* New Group subtle icon button */}
			{leftSidebarOpen && createNewGroup && (
				<button
					type="button"
					onClick={createNewGroup}
					className="flex items-center justify-center p-1.5 rounded transition-colors w-7 h-7 shrink-0 hover:bg-white/5"
					title="Create new group"
					aria-label="Create new group"
					data-testid="sidebar-new-group-btn"
				>
					<FolderPlus className="w-4 h-4 opacity-60" />
				</button>
			)}

			{/* Optional live-dot Crew HQ footer trigger + compact Watchdog pill (Encore: crew, lazy) */}
			{leftSidebarOpen && crewEnabled && (
				<Suspense fallback={null}>
					<LazyCrewSidebarFooterSlot
						theme={theme}
						colorBlindMode={colorBlindMode}
						shortcuts={shortcuts}
					/>
				</Suspense>
			)}

			{/* Unread agents filter toggle */}
			{leftSidebarOpen && (
				<button
					type="button"
					onClick={toggleShowUnreadAgentsOnly}
					className="relative flex items-center justify-center p-1.5 rounded transition-colors w-7 h-7 shrink-0 hover:bg-white/5"
					style={{ color: showUnreadAgentsOnly ? theme.colors.accent : undefined }}
					aria-pressed={showUnreadAgentsOnly}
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
