import React, { useCallback, useRef, useState, memo } from 'react';
import { createPortal } from 'react-dom';
import { Clock, LayoutGrid, Pencil, Smile, Ungroup, X } from 'lucide-react';
import type { TabGroup, Theme } from '../../types';
import { useFocusAfterRender } from '../../hooks/utils/useFocusAfterRender';
import { requestBreakApartTabGroup, requestCloseTabGroup } from '../../services/tabGroupConfirm';
import { collectLeafTabRefs } from '../../utils/panelLayout';
import { useSettingsStore } from '../../stores/settingsStore';
import { EmojiPickerOverlay } from '../ui';
import { isImeComposing } from '../../utils/ime';
import { TabChipShell } from './TabChipShell';
import { TabOverlayMenu, TabOverlayMenuItem, TabStandardOverlayActions } from './TabOverlayMenu';

export interface GroupTabChipProps {
	group: TabGroup;
	isActive: boolean;
	theme: Theme;
	/** Activate the group (renders its tiled layout in the panel). */
	onSelect: (groupId: string) => void;
	/** Commit a new name for the group (raw input; upstream trims + auto-name fallback). */
	onRename?: (groupId: string, name: string) => void;
	/** Park the whole group until later. Omitted where snooze does not apply. */
	onSnooze?: (groupId: string) => void;
	/** Set the group's chip emoji (empty string clears it back to the grid glyph). */
	onSetEmoji?: (groupId: string, emoji: string) => void;
	/** Break the group apart into standalone tabs (gated by this chip's confirm dialog). */
	onBreakApart?: (groupId: string) => void;
	/** Close every tab in the group (gated by this chip's confirm dialog). */
	onClose?: (groupId: string) => void;
	// --- Drag-to-reorder (identical contract to the other tab items) ---
	onDragStart?: (tabId: string, e: React.DragEvent) => void;
	onDragOver?: (tabId: string, e: React.DragEvent) => void;
	onDragEnd?: () => void;
	onDrop?: (tabId: string, e: React.DragEvent) => void;
	isDragging?: boolean;
	isDragOver?: boolean;
	registerRef?: (el: HTMLDivElement | null) => void;
	/** Stable callback - receives the group id */
	onMoveToFirst?: (tabId: string) => void;
	/** Stable callback - receives the group id */
	onMoveToLast?: (tabId: string) => void;
	isFirstTab?: boolean;
	isLastTab?: boolean;
}

/**
 * A tiled tab group rendered as a single chip in the tab strip. Mirrors the other
 * tab items: a split/grid glyph, the group's (truncated) name, a hover overlay
 * menu (Rename group / Break apart / Close group), and double-click-to-rename inline editing.
 *
 * Rename reuses the existing tab-rename interaction shape (double-click the chip,
 * or the "Rename group" overlay item) and is backed by the group-rename action.
 * "Break apart" is gated behind the shared modal-store `confirm` dialog (the same
 * one tab-close confirmations use) so a group is only dissolved on explicit
 * confirmation, keeping it distinct from the silent auto-dissolve that fires when a
 * group drops below two panes.
 */
export const GroupTabChip = memo(function GroupTabChip({
	group,
	isActive,
	theme,
	onSelect,
	onRename,
	onSnooze,
	onSetEmoji,
	onBreakApart,
	onClose,
	onDragStart,
	onDragOver,
	onDragEnd,
	onDrop,
	isDragging,
	isDragOver,
	registerRef,
	onMoveToFirst,
	onMoveToLast,
	isFirstTab,
	isLastTab,
}: GroupTabChipProps) {
	const renameTabGroupKeys = useSettingsStore((s) => s.tabShortcuts.renameTabGroup?.keys);

	// Inline rename editing (double-click the chip or the overlay item). Seeded
	// with the current name; committing an empty value falls back to the auto name
	// upstream (the group-rename action handles the fallback).
	const [isRenaming, setIsRenaming] = useState(false);
	const [renameValue, setRenameValue] = useState(group.name);
	const inputRef = useRef<HTMLInputElement>(null);
	useFocusAfterRender(inputRef, isRenaming);

	const startRename = useCallback(() => {
		if (!onRename) return;
		setRenameValue(group.name);
		setIsRenaming(true);
	}, [onRename, group.name]);

	// Change-icon flow: opens the shared emoji selector (the same emoji-mart picker
	// agent-list groups use). Selecting an emoji sets it on the group chip; the
	// picker's own close button / Escape / backdrop dismiss without changing it.
	const [isPickingEmoji, setIsPickingEmoji] = useState(false);

	const startPickEmoji = useCallback(() => {
		if (!onSetEmoji) return;
		setIsPickingEmoji(true);
	}, [onSetEmoji]);

	const handleEmojiSelect = useCallback(
		(emoji: string) => {
			onSetEmoji?.(group.id, emoji);
		},
		[onSetEmoji, group.id]
	);

	const commitRename = useCallback(() => {
		if (!isRenaming) return;
		setIsRenaming(false);
		onRename?.(group.id, renameValue);
	}, [isRenaming, onRename, group.id, renameValue]);

	const cancelRename = useCallback(() => {
		setIsRenaming(false);
		setRenameValue(group.name);
	}, [group.name]);

	const handleRenameKeyDown = useCallback(
		(e: React.KeyboardEvent<HTMLInputElement>) => {
			if (e.key === 'Enter' && !isImeComposing(e)) {
				e.preventDefault();
				commitRename();
			} else if (e.key === 'Escape' && !isImeComposing(e)) {
				e.preventDefault();
				cancelRename();
			}
		},
		[commitRename, cancelRename]
	);

	// Break apart and Close group both gate behind the shared confirm dialog
	// (Enter confirms). Break apart returns the panes to the strip; Close group
	// closes every tab in it.
	const requestBreakApart = useCallback(() => {
		if (!onBreakApart) return;
		requestBreakApartTabGroup(group, () => onBreakApart(group.id));
	}, [onBreakApart, group]);

	const handleCloseGroup = useCallback(() => {
		if (!onClose) return;
		requestCloseTabGroup(group, collectLeafTabRefs(group.layout).length, () => onClose(group.id));
	}, [onClose, group]);

	const hasOverlayActions = !!(onRename || onSetEmoji || onBreakApart || onClose || onSnooze);

	return (
		<>
			<TabChipShell
				tabId={group.id}
				isActive={isActive}
				theme={theme}
				appearance="group"
				title={group.name}
				onSelect={onSelect}
				selectEnabled={!isRenaming}
				onDoubleClick={startRename}
				draggable={!isRenaming}
				onDragStart={onDragStart}
				onDragOver={onDragOver}
				onDragEnd={onDragEnd}
				onDrop={onDrop}
				isDragging={isDragging}
				isDragOver={isDragOver}
				registerRef={registerRef}
				overlayEnabled={!isRenaming && hasOverlayActions}
				renderOverlay={(closeOverlay) => (
					<TabOverlayMenu theme={theme} onClose={closeOverlay} minWidth="12.5rem">
						{onRename && (
							<TabOverlayMenuItem
								icon={Pencil}
								label="Rename Tab Group"
								shortcutKeys={renameTabGroupKeys}
								onClick={startRename}
							/>
						)}
						{onSetEmoji && (
							<TabOverlayMenuItem icon={Smile} label="Change icon" onClick={startPickEmoji} />
						)}
						{onSnooze && (
							<TabOverlayMenuItem
								icon={Clock}
								label="Snooze group"
								onClick={() => onSnooze(group.id)}
							/>
						)}
						{onBreakApart && (
							<TabOverlayMenuItem icon={Ungroup} label="Break apart" onClick={requestBreakApart} />
						)}
						{onClose && (
							<TabOverlayMenuItem icon={X} label="Close group" onClick={handleCloseGroup} />
						)}
						<TabStandardOverlayActions
							tabId={group.id}
							onMoveToFirst={onMoveToFirst}
							onMoveToLast={onMoveToLast}
							isFirstTab={isFirstTab}
							isLastTab={isLastTab}
						/>
					</TabOverlayMenu>
				)}
			>
				{group.emoji ? (
					<span className="text-sm leading-none shrink-0" aria-hidden="true">
						{group.emoji}
					</span>
				) : (
					<LayoutGrid className="w-3.5 h-3.5 shrink-0" />
				)}
				{isRenaming ? (
					<input
						ref={inputRef}
						value={renameValue}
						onChange={(e) => setRenameValue(e.target.value)}
						onKeyDown={handleRenameKeyDown}
						onBlur={commitRename}
						onClick={(e) => e.stopPropagation()}
						onDoubleClick={(e) => e.stopPropagation()}
						className="bg-transparent outline-none border-b w-24 text-xs"
						style={{
							color: isActive ? theme.colors.accentForeground : theme.colors.textMain,
							borderColor: theme.colors.accent,
						}}
					/>
				) : (
					<span data-tab-label className={isActive ? 'whitespace-nowrap' : 'truncate'}>
						{group.name}
					</span>
				)}
			</TabChipShell>

			{/* Change-icon emoji selector (shared with agent-list groups). Portaled to
			    the body so its backdrop clicks don't bubble into the chip's activate
			    handler. */}
			{isPickingEmoji &&
				onSetEmoji &&
				createPortal(
					<EmojiPickerOverlay
						theme={theme}
						onSelect={handleEmojiSelect}
						onClose={() => setIsPickingEmoji(false)}
					/>,
					document.body
				)}
		</>
	);
});
