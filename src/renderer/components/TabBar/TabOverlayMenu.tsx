import React, { createContext, useContext, useMemo } from 'react';
import { ChevronsLeft, ChevronsRight, Clock, X, type LucideIcon } from 'lucide-react';
import type { Theme } from '../../types';
import { useSettingsStore } from '../../stores/settingsStore';
import { ShortcutHint } from '../ui/ShortcutHint';

interface TabOverlayMenuContextValue {
	theme: Theme;
	onClose: () => void;
}

const TabOverlayMenuContext = createContext<TabOverlayMenuContextValue | null>(null);

function useTabOverlayMenuContext(): TabOverlayMenuContextValue {
	const ctx = useContext(TabOverlayMenuContext);
	if (!ctx) {
		throw new Error(
			'TabOverlayMenuItem and TabOverlayDivider must be rendered inside TabOverlayMenu'
		);
	}
	return ctx;
}

export interface TabOverlayMenuProps {
	theme: Theme;
	/** Called when a menu item requests the overlay to close. */
	onClose: () => void;
	/** Optional header block rendered above the padded action list (e.g. session ID or URL). */
	header?: React.ReactNode;
	/** Minimum width of the menu container. Default: '13.75rem'. */
	minWidth?: string;
	/** Optional maximum width (used by BrowserTabItem for long URLs). */
	maxWidth?: string;
	/** Allow wrapping instead of whitespace-nowrap. Default: false. */
	allowWrap?: boolean;
	children: React.ReactNode;
}

/**
 * Shared container for tab chip hover/long-press overlay menus.
 * Connects directly below the tab chip like an open folder and provides
 * theme + close callback via context to menu items and dividers.
 */
export function TabOverlayMenu({
	theme,
	onClose,
	header,
	minWidth = '13.75rem',
	maxWidth,
	allowWrap = false,
	children,
}: TabOverlayMenuProps) {
	const ctxValue = useMemo(() => ({ theme, onClose }), [theme, onClose]);

	return (
		<TabOverlayMenuContext.Provider value={ctxValue}>
			<div
				className={`shadow-xl overflow-hidden ${allowWrap ? '' : 'whitespace-nowrap'}`.trim()}
				style={{
					backgroundColor: theme.colors.bgSidebar,
					borderLeft: `1px solid ${theme.colors.border}`,
					borderRight: `1px solid ${theme.colors.border}`,
					borderBottom: `1px solid ${theme.colors.border}`,
					borderBottomLeftRadius: '8px',
					borderBottomRightRadius: '8px',
					minWidth,
					...(maxWidth ? { maxWidth } : {}),
				}}
			>
				{header}
				<div className="p-1">{children}</div>
			</div>
		</TabOverlayMenuContext.Provider>
	);
}

export interface TabOverlayMenuItemProps {
	icon: LucideIcon;
	/** Optional icon color override (defaults to theme.colors.textDim). */
	iconColor?: string;
	/** Optional extra classes for the icon (e.g. 'fill-current'). */
	iconClassName?: string;
	label: React.ReactNode;
	/** Optional shortcut chord keys rendered via ShortcutHint. */
	shortcutKeys?: string[];
	onClick: () => void;
	/** Whether clicking closes the overlay menu. Default: true. */
	closeOnClick?: boolean;
	disabled?: boolean;
	title?: string;
	'data-testid'?: string;
}

/**
 * Shared action row inside a TabOverlayMenu. Automatically stops click
 * propagation and closes the overlay (unless closeOnClick is false), so
 * callers do not need per-action wrapper callbacks.
 */
export function TabOverlayMenuItem({
	icon: Icon,
	iconColor,
	iconClassName,
	label,
	shortcutKeys,
	onClick,
	closeOnClick = true,
	disabled = false,
	title,
	'data-testid': testId,
}: TabOverlayMenuItemProps) {
	const { theme, onClose } = useTabOverlayMenuContext();

	const handleClick = (e: React.MouseEvent) => {
		e.stopPropagation();
		if (disabled) return;
		onClick();
		if (closeOnClick) {
			onClose();
		}
	};

	return (
		<button
			onClick={handleClick}
			data-testid={testId}
			className={`w-full flex items-center gap-2 px-2 py-1.5 rounded text-xs transition-colors ${
				disabled ? 'opacity-40 cursor-default' : 'hover:bg-white/10'
			}`}
			style={{ color: theme.colors.textMain }}
			disabled={disabled}
			title={title}
		>
			<Icon
				className={`w-3.5 h-3.5 ${iconClassName ?? ''}`.trim()}
				style={{ color: iconColor ?? theme.colors.textDim }}
			/>
			{label}
			{shortcutKeys && <ShortcutHint keys={shortcutKeys} theme={theme} />}
		</button>
	);
}

/** Horizontal separator between sections in a TabOverlayMenu. */
export function TabOverlayDivider() {
	const { theme } = useTabOverlayMenuContext();
	return <div className="my-1 border-t" style={{ borderColor: theme.colors.border }} />;
}

export interface TabStandardOverlayActionsProps {
	tabId: string;
	/** Show Snooze Tab action with shortcut hint. Omit when rendered earlier or unsupported. */
	onSnooze?: (tabId: string) => void;
	onMoveToFirst?: (tabId: string) => void;
	onMoveToLast?: (tabId: string) => void;
	isFirstTab?: boolean;
	isLastTab?: boolean;
	/** Render a divider above the Move section when move actions exist. Default: true. */
	dividerBeforeMove?: boolean;
	/** Optional section placed between Move actions and Close actions (e.g. terminal buffer or browser content). */
	betweenMoveAndClose?: React.ReactNode;
	/** Close this tab. Omit to suppress the entire Close section (e.g. GroupTabChip). */
	onClose?: (tabId: string) => void;
	/** Disable "Close Tab" when totalTabs === 1 (AITab keeps at least one tab open). Default: false. */
	disableCloseWhenSingle?: boolean;
	/** Called before bulk close actions (Close Other / Left / Right) to select this tab first. */
	onSelect?: (tabId: string) => void;
	onCloseOtherTabs?: (tabId: string) => void;
	onCloseTabsLeft?: (tabId: string) => void;
	onCloseTabsRight?: (tabId: string) => void;
	totalTabs?: number;
	tabIndex?: number;
}

/**
 * Reusable Snooze / Move to First & Last / Close Tab & bulk-close blocks
 * shared across all tab overlay menus.
 */
export function TabStandardOverlayActions({
	tabId,
	onSnooze,
	onMoveToFirst,
	onMoveToLast,
	isFirstTab,
	isLastTab,
	dividerBeforeMove = true,
	betweenMoveAndClose,
	onClose,
	disableCloseWhenSingle = false,
	onSelect,
	onCloseOtherTabs,
	onCloseTabsLeft,
	onCloseTabsRight,
	totalTabs,
	tabIndex,
}: TabStandardOverlayActionsProps) {
	const tabShortcuts = useSettingsStore((s) => s.tabShortcuts);
	const showMoveFirst = !!(onMoveToFirst && !isFirstTab);
	const showMoveLast = !!(onMoveToLast && !isLastTab);
	const showMoveSection = showMoveFirst || showMoveLast;

	return (
		<>
			{onSnooze && (
				<TabOverlayMenuItem
					icon={Clock}
					label="Snooze Tab"
					shortcutKeys={tabShortcuts.snoozeTab?.keys}
					onClick={() => onSnooze(tabId)}
				/>
			)}

			{showMoveSection && dividerBeforeMove && <TabOverlayDivider />}

			{showMoveFirst && (
				<TabOverlayMenuItem
					icon={ChevronsLeft}
					label="Move to First Position"
					shortcutKeys={tabShortcuts.moveTabToStart?.keys}
					onClick={() => onMoveToFirst(tabId)}
				/>
			)}

			{showMoveLast && (
				<TabOverlayMenuItem
					icon={ChevronsRight}
					label="Move to Last Position"
					shortcutKeys={tabShortcuts.moveTabToEnd?.keys}
					onClick={() => onMoveToLast(tabId)}
				/>
			)}

			{betweenMoveAndClose}

			{onClose && (
				<>
					<TabOverlayDivider />
					<TabOverlayMenuItem
						icon={X}
						label="Close Tab"
						shortcutKeys={tabShortcuts.closeTab?.keys}
						disabled={disableCloseWhenSingle && totalTabs === 1}
						onClick={() => onClose(tabId)}
					/>

					{onCloseOtherTabs && (
						<TabOverlayMenuItem
							icon={X}
							label="Close Other Tabs"
							shortcutKeys={tabShortcuts.closeOtherTabs?.keys}
							disabled={totalTabs === 1}
							onClick={() => {
								onSelect?.(tabId);
								onCloseOtherTabs(tabId);
							}}
						/>
					)}

					{onCloseTabsLeft && (
						<TabOverlayMenuItem
							icon={ChevronsLeft}
							label="Close Tabs to Left"
							shortcutKeys={tabShortcuts.closeTabsLeft?.keys}
							disabled={tabIndex === 0}
							onClick={() => {
								onSelect?.(tabId);
								onCloseTabsLeft(tabId);
							}}
						/>
					)}

					{onCloseTabsRight && (
						<TabOverlayMenuItem
							icon={ChevronsRight}
							label="Close Tabs to Right"
							shortcutKeys={tabShortcuts.closeTabsRight?.keys}
							disabled={tabIndex === (totalTabs ?? 1) - 1}
							onClick={() => {
								onSelect?.(tabId);
								onCloseTabsRight(tabId);
							}}
						/>
					)}
				</>
			)}
		</>
	);
}
