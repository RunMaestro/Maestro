import { lazy, memo, Suspense, useRef } from 'react';
import { PanelLeftClose, PanelLeftOpen, Bell, Bot, MessageSquarePlus } from 'lucide-react';
import type { Theme, Shortcut } from '../../types';
import { formatShortcutKeys } from '../../utils/shortcutFormatter';
import { useFeedbackDraftStore } from '../../stores/feedbackDraftStore';
import { selectStudioEnabled, useSettingsStore } from '../../stores/settingsStore';
import { useUIStore } from '../../stores/uiStore';
import { useFittingStep } from '../../hooks/ui/useOptionalLabelFits';
import { PluginUiItemsSlot } from '../plugins/PluginUiItemsSlot';
import { CornerDot } from '../ui/CornerDot';
import { VoiceDockButton } from '../ACappella/VoiceDock';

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
	addNewSession: () => void;
	openFeedback?: () => void;
	toggleShowUnreadAgentsOnly: () => void;
}

interface SidebarPrimaryActionsProps {
	theme: Theme;
	addNewSession: () => void;
	openFeedback?: () => void;
}

/**
 * New Agent and Feedback. As the row runs out of space both buttons step down
 * together: icon and label, then label, then icon. Each step is measured,
 * because the font size and the footer's optional neighbors (Crew, plugin
 * items) decide the fit as much as the Left Bar's width does.
 *
 * `minmax(max-content, 1fr)` is what makes the row overflow instead of the
 * labels. The `p-1 -m-1` pair keeps the draft dot, which hangs off the corner,
 * inside the box that clips.
 */
function SidebarPrimaryActions({ theme, addNewSession, openFeedback }: SidebarPrimaryActionsProps) {
	const feedbackMinimized = useFeedbackDraftStore((s) => s.isMinimized);
	const rowRef = useRef<HTMLDivElement>(null);
	const step = useFittingStep(rowRef, { steps: 2 });
	const labelsFit = step < 2;
	const showIcons = step !== 1;
	const iconClass = `${labelsFit ? 'w-3 h-3' : 'w-4 h-4'} shrink-0`;
	const buttonClass =
		'w-full flex items-center justify-center gap-2 px-1.5 py-2 rounded text-xs font-bold transition-colors hover:opacity-90 whitespace-nowrap';
	const buttonStyle = {
		backgroundColor: theme.colors.accent,
		color: theme.colors.accentForeground,
	};

	return (
		<div
			ref={rowRef}
			className="flex-1 min-w-0 grid gap-2 p-1 -m-1 overflow-hidden"
			style={{ gridTemplateColumns: 'repeat(2, minmax(max-content, 1fr))' }}
			data-labels-fit={labelsFit}
		>
			<button
				type="button"
				onClick={addNewSession}
				className={buttonClass}
				data-new-agent-button
				style={buttonStyle}
				title="Create new agent"
				aria-label={labelsFit ? undefined : 'New Agent'}
			>
				{showIcons && <Bot className={iconClass} />}
				{labelsFit && <span className="shrink-0">New Agent</span>}
			</button>

			<div className="relative">
				<button
					type="button"
					onClick={openFeedback}
					disabled={!openFeedback}
					data-feedback-button="true"
					className={`${buttonClass} disabled:opacity-50 disabled:cursor-not-allowed`}
					style={buttonStyle}
					title={feedbackMinimized ? 'Resume feedback draft' : 'Send product feedback'}
					aria-label={labelsFit ? undefined : 'Feedback'}
				>
					{showIcons && <MessageSquarePlus className={iconClass} />}
					{labelsFit && <span className="shrink-0">Feedback</span>}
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
	);
}

export const SidebarActions = memo(function SidebarActions({
	theme,
	leftSidebarOpen,
	hasNoSessions,
	shortcuts,
	showUnreadAgentsOnly,
	hasUnreadAgents,
	addNewSession,
	openFeedback,
	toggleShowUnreadAgentsOnly,
}: SidebarActionsProps) {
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

			{/* A Cappella's on/off switch, shaped like the bell on the far side so the
			    footer balances. Renders nothing while voice is off. */}
			{leftSidebarOpen && <VoiceDockButton theme={theme} shortcuts={shortcuts} />}

			{leftSidebarOpen && (
				<SidebarPrimaryActions
					theme={theme}
					addNewSession={addNewSession}
					openFeedback={openFeedback}
				/>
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
					className="relative flex items-center justify-center p-2 rounded transition-colors w-8 h-8 shrink-0 hover:bg-white/5"
					// An outline like every other footer icon: the filter shows by the
					// accent stroke, not a filled box.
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
