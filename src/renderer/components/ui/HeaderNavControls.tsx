import React, { memo } from 'react';
import { ArrowLeft, ArrowRight, PanelLeft, Search } from 'lucide-react';
import type { Theme } from '../../types';
import { useNavHistoryStore } from '../../stores/navHistoryStore';
import { useUIStore } from '../../stores/uiStore';
import { useModalStore } from '../../stores/modalStore';
import { useSettingsStore } from '../../stores/settingsStore';
import { formatShortcutKeys } from '../../utils/shortcutFormatter';

interface HeaderNavControlsProps {
	theme: Theme;
	/** Show the sidebar toggle icon to the left of Back/Forward (used in top titlebar). */
	showSidebarToggle?: boolean;
	/** Disable collapsing the sidebar when there are no sessions. */
	disableSidebarCollapse?: boolean;
	/** Compact button sizing for tight rows. */
	compact?: boolean;
}

const NO_DRAG_STYLE = { WebkitAppRegion: 'no-drag' } as React.CSSProperties;

export const HeaderNavControls = memo(function HeaderNavControls({
	theme,
	showSidebarToggle = false,
	disableSidebarCollapse = false,
	compact = false,
}: HeaderNavControlsProps) {
	const canGoBack = useNavHistoryStore((s) => s.canGoBack);
	const canGoForward = useNavHistoryStore((s) => s.canGoForward);
	const goBack = useNavHistoryStore((s) => s.goBack);
	const goForward = useNavHistoryStore((s) => s.goForward);
	const leftSidebarOpen = useUIStore((s) => s.leftSidebarOpen);
	const setLeftSidebarOpen = useUIStore((s) => s.setLeftSidebarOpen);
	const shortcuts = useSettingsStore((s) => s.shortcuts);

	const backShortcut = shortcuts.navBack?.keys?.length
		? ` (${formatShortcutKeys(shortcuts.navBack.keys)})`
		: '';
	const forwardShortcut = shortcuts.navForward?.keys?.length
		? ` (${formatShortcutKeys(shortcuts.navForward.keys)})`
		: '';
	const sidebarShortcut = shortcuts.toggleSidebar?.keys?.length
		? ` (${formatShortcutKeys(shortcuts.toggleSidebar.keys)})`
		: '';

	const btnClass = compact
		? 'flex items-center justify-center w-6 h-6 rounded-md transition-colors hover:bg-white/10 disabled:opacity-30 disabled:hover:bg-transparent disabled:cursor-default'
		: 'flex items-center justify-center w-7 h-7 rounded-md transition-colors hover:bg-white/10 disabled:opacity-30 disabled:hover:bg-transparent disabled:cursor-default';
	const iconClass = compact ? 'w-3.5 h-3.5' : 'w-4 h-4';

	return (
		<div
			className="flex items-center gap-0.5 shrink-0"
			style={NO_DRAG_STYLE}
			data-testid="header-nav-controls"
		>
			{showSidebarToggle && (
				<button
					type="button"
					disabled={disableSidebarCollapse && leftSidebarOpen}
					onClick={() => setLeftSidebarOpen(!leftSidebarOpen)}
					className={btnClass}
					style={{ color: leftSidebarOpen ? theme.colors.textMain : theme.colors.textDim }}
					title={`${leftSidebarOpen ? 'Hide' : 'Show'} sidebar${sidebarShortcut}`}
					aria-label={leftSidebarOpen ? 'Hide sidebar' : 'Show sidebar'}
					data-testid="titlebar-sidebar-toggle"
				>
					<PanelLeft className={iconClass} />
				</button>
			)}
			<button
				type="button"
				disabled={!canGoBack}
				onClick={goBack}
				className={btnClass}
				style={{ color: canGoBack ? theme.colors.textMain : theme.colors.textDim }}
				title={`Back${backShortcut}`}
				aria-label="Navigate Back"
				data-testid="header-nav-back"
			>
				<ArrowLeft className={iconClass} />
			</button>
			<button
				type="button"
				disabled={!canGoForward}
				onClick={goForward}
				className={btnClass}
				style={{ color: canGoForward ? theme.colors.textMain : theme.colors.textDim }}
				title={`Forward${forwardShortcut}`}
				aria-label="Navigate Forward"
				data-testid="header-nav-forward"
			>
				<ArrowRight className={iconClass} />
			</button>
			<button
				type="button"
				onClick={() => useModalStore.getState().openModal('globalAiSearch')}
				className={btnClass}
				style={{ color: theme.colors.textDim }}
				title="AI Search Anything"
				aria-label="AI Search Anything"
				data-testid="header-ai-search"
			>
				<Search className={iconClass} />
			</button>
		</div>
	);
});
