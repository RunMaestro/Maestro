import React, { useCallback, useEffect, useMemo, useRef } from 'react';
import { X } from 'lucide-react';
import type { Theme } from '../../types';
import { useTabHoverOverlay } from '../../hooks/tabs/useTabHoverOverlay';
import { useSettingsStore } from '../../stores/settingsStore';
import { LongPressable } from '../shared/LongPressable';
import { shortcutSuffix } from '../ui/ShortcutHint';
import { TabOverlayPortal } from './TabOverlayPortal';

export interface TabChipShellProps {
	/** Stable identifier passed to select/close/drag callbacks. */
	tabId: string;
	/** Optional override for data-tab-id attribute (defaults to tabId). */
	dataTabId?: string;
	isActive: boolean;
	theme: Theme;
	/** Standard browser-style tab chip or accent-tinted group chip. Default: 'tab'. */
	appearance?: 'tab' | 'group';
	/** Extra className merged onto the chip root (e.g. 'chrome-raised-active'). */
	className?: string;
	title?: string;
	onSelect: (tabId: string) => void;
	/** When provided and canClose is true, enables middle-click close and the inline close button. */
	onClose?: (tabId: string) => void;
	/** Whether closing this tab is allowed (middle-click and inline X button). Default: true when onClose is provided. */
	canClose?: boolean;
	/** Optional double-click handler (e.g. rename). */
	onDoubleClick?: () => void;
	/** Whether clicking/Enter/Space triggers onSelect. Default: true. */
	selectEnabled?: boolean;
	/** Whether HTML5 dragging is enabled on the chip. Default: true. */
	draggable?: boolean;
	onDragStart?: (tabId: string, e: React.DragEvent) => void;
	onDrag?: (e: React.DragEvent) => void;
	onDragOver?: (tabId: string, e: React.DragEvent) => void;
	onDragEnd?: () => void;
	onDrop?: (tabId: string, e: React.DragEvent) => void;
	isDragging?: boolean;
	isDragOver?: boolean;
	registerRef?: (el: HTMLDivElement | null) => void;
	/** Optional guard controlling whether the hover/long-press overlay may open. */
	shouldOpenOverlay?: () => boolean;
	/** Whether the overlay portal is allowed to open or stay open. Default: true. */
	overlayEnabled?: boolean;
	/** Mirror hover/overlay open-close on keyboard focus/blur (used by Terminal and Browser tabs). */
	openOverlayOnFocus?: boolean;
	/** Shortcut hint badge number (1-9 for Cmd+1-9, 0 for Cmd+0/last tab). */
	shortcutHint?: number | null;
	/** Status indicators rendered before the shortcut hint badge. */
	leadingIndicators?: React.ReactNode;
	/** Main inline chip content (kind icon, data-tab-label, badges). */
	children: React.ReactNode;
	/** Renders the hover/long-press overlay menu content inside TabOverlayPortal. */
	renderOverlay?: (closeOverlay: () => void) => React.ReactNode;
}

/**
 * Shared chrome shell for tab strip chips (AI, file, terminal, browser, group).
 * Owns hover/long-press overlay bookkeeping, active/hover styles, drag/drop and
 * middle-click bindings, shortcut hint badge, inline close button, and the
 * TabOverlayPortal host.
 */
export function TabChipShell({
	tabId,
	dataTabId,
	isActive,
	theme,
	appearance = 'tab',
	className,
	title,
	onSelect,
	onClose,
	canClose = true,
	onDoubleClick,
	selectEnabled = true,
	draggable = true,
	onDragStart,
	onDrag,
	onDragOver,
	onDragEnd,
	onDrop,
	isDragging = false,
	isDragOver = false,
	registerRef,
	shouldOpenOverlay,
	overlayEnabled = true,
	openOverlayOnFocus = false,
	shortcutHint,
	leadingIndicators,
	children,
	renderOverlay,
}: TabChipShellProps) {
	const shouldOpenRef = useRef(shouldOpenOverlay);
	shouldOpenRef.current = shouldOpenOverlay;
	const overlayEnabledRef = useRef(overlayEnabled);
	overlayEnabledRef.current = overlayEnabled;

	const checkShouldOpen = useCallback(() => {
		if (!overlayEnabledRef.current) return false;
		return shouldOpenRef.current ? shouldOpenRef.current() : true;
	}, []);

	const {
		isHovered,
		overlayOpen,
		setOverlayOpen,
		overlayPosition,
		setOverlayRef,
		positionReady,
		setTabRef,
		openOverlay,
		cancelHoverOpen,
		handleContextMenu,
		handleMouseEnter,
		handleMouseLeave,
		overlayMouseEnter,
		overlayMouseLeave,
		isOverOverlayRef,
	} = useTabHoverOverlay({
		registerRef,
		shouldOpen: checkShouldOpen,
	});

	const closeTabKeys = useSettingsStore((s) => s.tabShortcuts.closeTab?.keys);

	useEffect(() => {
		if (!overlayEnabled) {
			setOverlayOpen(false);
		}
	}, [overlayEnabled, setOverlayOpen]);

	const closeOverlay = useCallback(() => {
		setOverlayOpen(false);
	}, [setOverlayOpen]);

	const closeAllowed = canClose && !!onClose;

	const handleSelect = useCallback(() => {
		if (!selectEnabled) return;
		cancelHoverOpen();
		onSelect(tabId);
	}, [selectEnabled, cancelHoverOpen, onSelect, tabId]);

	const handleMouseDown = useCallback(
		(e: React.MouseEvent) => {
			if (e.button === 1 && closeAllowed) {
				e.preventDefault();
				onClose(tabId);
			}
		},
		[closeAllowed, onClose, tabId]
	);

	const handleCloseClick = useCallback(
		(e: React.MouseEvent) => {
			e.stopPropagation();
			onClose?.(tabId);
		},
		[onClose, tabId]
	);

	const handleDragStart = useCallback(
		(e: React.DragEvent) => {
			onDragStart?.(tabId, e);
		},
		[onDragStart, tabId]
	);

	const handleDragOver = useCallback(
		(e: React.DragEvent) => {
			onDragOver?.(tabId, e);
		},
		[onDragOver, tabId]
	);

	const handleDrop = useCallback(
		(e: React.DragEvent) => {
			onDrop?.(tabId, e);
		},
		[onDrop, tabId]
	);

	const handleChipMouseLeave = useCallback(() => {
		if (appearance === 'group' && isOverOverlayRef.current) return;
		handleMouseLeave();
	}, [appearance, isOverOverlayRef, handleMouseLeave]);

	const handleBlur = useCallback(() => {
		if (isOverOverlayRef.current) return;
		handleMouseLeave();
		setOverlayOpen(false);
	}, [isOverOverlayRef, handleMouseLeave, setOverlayOpen]);

	const handleKeyDown = useCallback(
		(e: React.KeyboardEvent) => {
			if (!selectEnabled || e.target !== e.currentTarget) return;
			if (e.key === 'Enter' || e.key === ' ') {
				e.preventDefault();
				handleSelect();
			}
		},
		[selectEnabled, handleSelect]
	);

	const hoverBgColor = theme.mode === 'light' ? 'rgba(0, 0, 0, 0.06)' : 'rgba(255, 255, 255, 0.08)';

	const tabStyle = useMemo<React.CSSProperties>(() => {
		if (appearance === 'group') {
			return {
				color: isActive ? theme.colors.accentForeground : theme.colors.textMain,
				backgroundColor: isActive ? theme.colors.accent : isHovered ? hoverBgColor : 'transparent',
				'--tw-ring-color': theme.colors.accent,
			} as React.CSSProperties;
		}
		return {
			borderTopLeftRadius: '6px',
			borderTopRightRadius: '6px',
			backgroundColor: isActive
				? `color-mix(in srgb, ${theme.colors.bgMain} 74%, transparent)`
				: isHovered
					? hoverBgColor
					: 'transparent',
			borderTop: isActive ? `1px solid ${theme.colors.border}` : '1px solid transparent',
			borderLeft: isActive ? `1px solid ${theme.colors.border}` : '1px solid transparent',
			borderRight: isActive ? `1px solid ${theme.colors.border}` : '1px solid transparent',
			borderBottom: '1px solid transparent',
			marginBottom: isActive ? '-1px' : '0',
			zIndex: isActive ? 1 : 0,
			'--tw-ring-color': theme.colors.accent,
		} as React.CSSProperties;
	}, [
		appearance,
		isActive,
		isHovered,
		theme.colors.accentForeground,
		theme.colors.textMain,
		theme.colors.bgMain,
		theme.colors.border,
		theme.colors.accent,
		hoverBgColor,
	]);

	const rootClassName =
		appearance === 'group'
			? `flex items-center gap-1.5 shrink-0 px-2 py-1 mb-1 rounded-t text-xs font-medium transition-colors cursor-pointer select-none outline-none focus-visible:ring-2 focus-visible:ring-inset ${
					isActive ? '' : 'max-w-[180px]'
				} ${isDragging ? 'opacity-50' : ''} ${isDragOver ? 'ring-2 ring-inset' : ''} ${className ?? ''}`.trim()
			: `relative flex items-center gap-1.5 px-3 py-1.5 cursor-pointer transition-all duration-150 select-none shrink-0 outline-none focus-visible:ring-2 focus-visible:ring-inset ${
					isDragging ? 'opacity-50' : ''
				} ${isDragOver ? 'ring-2 ring-inset' : ''} ${className ?? ''}`.trim();

	return (
		<LongPressable
			innerRef={setTabRef}
			onLongPress={openOverlay}
			data-tab-id={dataTabId ?? tabId}
			tabIndex={0}
			role="tab"
			aria-selected={isActive}
			className={rootClassName}
			style={tabStyle}
			title={overlayOpen ? undefined : title}
			onClick={handleSelect}
			onContextMenu={handleContextMenu}
			onDoubleClick={onDoubleClick}
			onMouseDown={closeAllowed ? handleMouseDown : undefined}
			onMouseEnter={handleMouseEnter}
			onMouseLeave={handleChipMouseLeave}
			onFocus={openOverlayOnFocus ? handleMouseEnter : undefined}
			onBlur={openOverlayOnFocus ? handleBlur : undefined}
			onKeyDown={handleKeyDown}
			draggable={draggable}
			onDragStart={handleDragStart}
			onDrag={onDrag}
			onDragOver={handleDragOver}
			onDragEnd={onDragEnd}
			onDrop={handleDrop}
		>
			{leadingIndicators}

			{shortcutHint !== null && shortcutHint !== undefined && (
				<span
					className="w-4 h-4 flex items-center justify-center rounded text-2xs font-medium shrink-0 opacity-50"
					data-tab-shortcut-hint
					style={{
						backgroundColor: theme.colors.border,
						color: theme.colors.textMain,
					}}
				>
					{shortcutHint}
				</span>
			)}

			{children}

			{closeAllowed && (isHovered || isActive) && (
				<button
					type="button"
					onClick={handleCloseClick}
					data-tab-close
					aria-label="Close tab"
					className="p-0.5 rounded hover:bg-[var(--bg-hover-wash)] transition-colors shrink-0"
					title={`Close tab${shortcutSuffix(closeTabKeys)}`}
				>
					<X className="w-3 h-3" style={{ color: theme.colors.textDim }} />
				</button>
			)}

			{renderOverlay && (
				<TabOverlayPortal
					open={overlayOpen && overlayEnabled}
					position={overlayPosition}
					positionReady={positionReady}
					setOverlayRef={setOverlayRef}
					onMouseEnter={overlayMouseEnter}
					onMouseLeave={overlayMouseLeave}
					onClose={closeOverlay}
					theme={theme}
				>
					{renderOverlay(closeOverlay)}
				</TabOverlayPortal>
			)}
		</LongPressable>
	);
}
