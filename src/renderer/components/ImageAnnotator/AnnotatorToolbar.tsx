/**
 * AnnotatorToolbar - Top-center floating toolbar for the image annotator.
 *
 * Pure UI: tool selection (pen / eraser / pan), undo, clear-with-inline-confirm,
 * settings drawer toggle, copy-to-clipboard, save, and cancel. Compositing and
 * clipboard writes are owned by the parent (`onSave` / `onCopy`); the toolbar
 * fires the "Copied annotated image to clipboard" Center Flash when `onCopy`
 * resolves so the success ack stays attached to the actual user click.
 *
 * Cmd/Ctrl+Z (undo), Cmd/Ctrl+S (save+exit), and Cmd/Ctrl+C (copy annotated
 * image) are bound at the window level so they work regardless of which
 * subtree of the modal currently owns focus.
 */

import { memo, useCallback, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import {
	ArrowUpRight,
	Check,
	Circle,
	Copy,
	Crop,
	Eraser,
	Move,
	PenLine,
	Scissors,
	Square,
	SlidersHorizontal,
	Trash2,
	Type,
	Undo2,
	X,
	type LucideIcon,
} from 'lucide-react';
import type { Theme } from '../../../shared/theme-types';
import { GhostIconButton } from '../ui/GhostIconButton';
import { HoverTooltip } from '../ui/HoverTooltip';
import { notifyCenterFlash } from '../../stores/centerFlashStore';
import { useSettingsStore } from '../../stores/settingsStore';
import { useEventListener } from '../../hooks/utils/useEventListener';
import { readableTextOn } from '../../../shared/colorContrast';
import {
	isFillableShapeTool,
	type AnnotatorTool,
	type UseAnnotatorStateReturn,
} from './useAnnotatorState';
import { ANNOTATOR_PALETTE, paletteHotkeyIndex } from './annotatorConstants';
import { isAnnotatorTextEntry } from './annotatorKeyboard';
import { formatShortcutKeys } from '../../utils/shortcutFormatter';
import { elevatedSurfaceStyle } from '../../utils/elevatedSurface';

interface AnnotatorToolbarProps {
	state: UseAnnotatorStateReturn;
	theme: Theme;
	drawerOpen: boolean;
	onToggleDrawer: () => void;
	/** Composite + persist. Parent handles the actual save flow. */
	onSave: () => void | Promise<void>;
	/** Composite + write to clipboard. Toolbar shows the success flash. */
	onCopy: () => Promise<void>;
	/** Cut the base image down to the armed crop selection. */
	onApplyCrop: () => void | Promise<void>;
	onCancel: () => void;
}

export const AnnotatorToolbar = memo(function AnnotatorToolbar({
	state,
	theme,
	drawerOpen,
	onToggleDrawer,
	onSave,
	onCopy,
	onApplyCrop,
	onCancel,
}: AnnotatorToolbarProps) {
	const { tool, activateTool, shapeFilled, strokes, shapes, texts, cropCount, undo, clear } = state;
	const [confirmingClear, setConfirmingClear] = useState(false);
	const confirmWrapRef = useRef<HTMLDivElement>(null);
	const [colorPickerOpen, setColorPickerOpen] = useState(false);
	const colorWrapRef = useRef<HTMLDivElement>(null);
	// Two different questions. "Clear all" only wipes drawables, so it stays
	// disabled on an image whose only edit is a crop; undo walks the whole
	// history, so a crop alone is enough to enable it.
	const hasDrawables = strokes.length > 0 || shapes.length > 0 || texts.length > 0;
	const hasContent = hasDrawables || cropCount > 0;

	// Current-color swatch. Resolution mirrors AnnotatorSettingsDrawer so the
	// toolbar always shows (and edits) the same color the drawer would: a
	// selected text/shape's color wins, otherwise the tool-appropriate default
	// (text tool → text color, anything else → pen color, since pen color drives
	// pen + all shapes).
	const defPenColor = useSettingsStore((s) => s.annotatorPenColor);
	const defTextColor = useSettingsStore((s) => s.annotatorTextColor);
	const setDefPenColor = useSettingsStore((s) => s.setAnnotatorPenColor);
	const setDefTextColor = useSettingsStore((s) => s.setAnnotatorTextColor);
	const selectedShape = state.selectedShapeId
		? (shapes.find((s) => s.id === state.selectedShapeId) ?? null)
		: null;
	const selectedText = state.selectedTextId
		? (texts.find((t) => t.id === state.selectedTextId) ?? null)
		: null;
	let currentColor: string;
	let setCurrentColor: (c: string) => void;
	if (selectedText) {
		currentColor = selectedText.style.color;
		setCurrentColor = (c) =>
			state.updateText(selectedText.id, { style: { ...selectedText.style, color: c } });
	} else if (selectedShape) {
		currentColor = selectedShape.style.color;
		setCurrentColor = (c) =>
			state.updateShape(selectedShape.id, { style: { ...selectedShape.style, color: c } });
	} else if (tool === 'text') {
		currentColor = defTextColor;
		setCurrentColor = setDefTextColor;
	} else {
		currentColor = defPenColor;
		setCurrentColor = setDefPenColor;
	}

	// Bare `1`..`8` pick the matching swatch, the same number drawn inside it in
	// the popover. Bound here because this is where the color target (selected
	// label, selected shape, or the tool's default) is resolved, so the hotkey
	// and a click on the swatch cannot disagree about what they recolor.
	const setCurrentColorRef = useRef(setCurrentColor);
	setCurrentColorRef.current = setCurrentColor;
	useEventListener(
		'keydown',
		(event) => {
			const e = event as KeyboardEvent;
			if (e.metaKey || e.ctrlKey || e.altKey) return;
			if (isAnnotatorTextEntry(e.target)) return;
			const index = paletteHotkeyIndex(e.key);
			if (index === null) return;
			e.preventDefault();
			setCurrentColorRef.current(ANNOTATOR_PALETTE[index]);
			setColorPickerOpen(false);
		},
		{ target: typeof document !== 'undefined' ? document : null }
	);

	// Cmd/Ctrl+Z (undo) and Cmd/Ctrl+S (save+exit) for the annotator.
	//
	// Attached at the *capture* phase on `window`, with `stopImmediatePropagation`
	// after we handle the event, so our handler always wins regardless of how
	// many other window-level keydown listeners (App's main keyboard handler,
	// other modals' useEventListener hooks, etc.) are registered. This is
	// defensive: the main keyboard handler already early-returns when the
	// annotator's modal layer is open, but we don't want to depend on that
	// invariant - annotator shortcuts should be self-contained.
	const undoRef = useRef(undo);
	undoRef.current = undo;
	const onSaveRef = useRef(onSave);
	onSaveRef.current = onSave;
	const handleCopyRef = useRef<() => Promise<void>>(() => Promise.resolve());
	useEffect(() => {
		const onKeyDown = (event: KeyboardEvent) => {
			// Only the annotator's OWN text fields get to keep these chords. A text
			// field underneath the overlay is stale focus, not an editing session -
			// deferring to it made Cmd+Z undo the user's chat message.
			if (isAnnotatorTextEntry(event.target)) return;
			const cmd = event.metaKey || event.ctrlKey;
			if (!cmd || event.shiftKey || event.altKey) return;
			const key = event.key.toLowerCase();
			if (key === 'z') {
				event.preventDefault();
				event.stopImmediatePropagation();
				undoRef.current();
			} else if (key === 's') {
				event.preventDefault();
				event.stopImmediatePropagation();
				void onSaveRef.current();
			} else if (key === 'c') {
				// In annotation mode there's no selectable text to copy, so we
				// hijack Cmd/Ctrl+C to copy the annotated composite - matching
				// what the toolbar's copy button does (including success flash).
				event.preventDefault();
				event.stopImmediatePropagation();
				void handleCopyRef.current();
			}
		};
		window.addEventListener('keydown', onKeyDown, { capture: true });
		return () => window.removeEventListener('keydown', onKeyDown, { capture: true });
	}, []);

	useEffect(() => {
		if (!confirmingClear) return;
		const onMouseDown = (e: MouseEvent) => {
			if (confirmWrapRef.current && !confirmWrapRef.current.contains(e.target as Node)) {
				setConfirmingClear(false);
			}
		};
		document.addEventListener('mousedown', onMouseDown);
		return () => document.removeEventListener('mousedown', onMouseDown);
	}, [confirmingClear]);

	useEffect(() => {
		if (!hasDrawables && confirmingClear) setConfirmingClear(false);
	}, [hasDrawables, confirmingClear]);

	useEffect(() => {
		if (!colorPickerOpen) return;
		const onMouseDown = (e: MouseEvent) => {
			if (colorWrapRef.current && !colorWrapRef.current.contains(e.target as Node)) {
				setColorPickerOpen(false);
			}
		};
		document.addEventListener('mousedown', onMouseDown);
		return () => document.removeEventListener('mousedown', onMouseDown);
	}, [colorPickerOpen]);

	const handleConfirmClear = useCallback(() => {
		clear();
		setConfirmingClear(false);
	}, [clear]);

	const handleCopy = useCallback(async () => {
		try {
			await onCopy();
			notifyCenterFlash({ message: 'Copied annotated image to clipboard', color: 'green' });
		} catch {
			// Parent surfaces explicit copy errors; toolbar only confirms success.
		}
	}, [onCopy]);
	handleCopyRef.current = handleCopy;

	const handleSave = useCallback(() => {
		void onSave();
	}, [onSave]);

	const ICON_CLASS = 'w-5 h-5';
	const BUTTON_PADDING = 'p-2';

	// Square and Circle show the fill mode on their icon and in their label, so
	// the S / C toggle (and a second click on the active button) is visible.
	const renderToolButton = (
		value: AnnotatorTool,
		Icon: LucideIcon,
		label: string,
		shortcut: string
	) => {
		const active = tool === value;
		const fillable = isFillableShapeTool(value);
		const fullLabel = fillable ? `${label} (${shapeFilled ? 'filled' : 'border'})` : label;
		return (
			<HoverTooltip label={fullLabel} shortcut={shortcut} theme={theme} placement="left">
				<GhostIconButton
					onClick={() => activateTool(value)}
					ariaLabel={label}
					padding={BUTTON_PADDING}
					color={active ? theme.colors.accent : theme.colors.textMain}
					style={active ? { backgroundColor: `${theme.colors.accent}26` } : undefined}
				>
					<Icon className={ICON_CLASS} fill={fillable && shapeFilled ? 'currentColor' : 'none'} />
				</GhostIconButton>
			</HoverTooltip>
		);
	};

	// Horizontal divider for the vertical toolbar layout.
	const divider = (
		<div
			aria-hidden
			style={{
				width: 22,
				height: 1,
				backgroundColor: theme.colors.border,
				margin: '4px 0',
			}}
		/>
	);

	const canUndo = hasContent;

	// Slide the toolbar left when the settings drawer opens, so the drawer
	// can take the right edge without occluding the buttons. The drawer
	// itself is 320px wide; we leave a 24px gap on either side.
	// Keep in sync with `AnnotatorSettingsDrawer`'s aside width.
	const DRAWER_WIDTH = 360;
	const EDGE_GAP = 24;
	const rightOffset = drawerOpen ? DRAWER_WIDTH + EDGE_GAP : EDGE_GAP;

	return createPortal(
		<div
			role="toolbar"
			aria-label="Image annotator toolbar"
			aria-orientation="vertical"
			className="fixed top-1/2 flex flex-col items-center gap-1 rounded-xl px-1.5 py-2"
			style={
				{
					zIndex: 170,
					right: rightOffset,
					transform: 'translateY(-50%)',
					transition: 'right 200ms ease-out',
					backgroundColor: `${theme.colors.bgSidebar}d9`,
					backdropFilter: 'blur(12px) saturate(150%)',
					WebkitBackdropFilter: 'blur(12px) saturate(150%)',
					border: `1px solid ${theme.colors.border}`,
					boxShadow: '0 8px 24px -8px rgba(0, 0, 0, 0.5)',
					pointerEvents: 'auto',
					// Electron has a 40px draggable title bar (`-webkit-app-region:
					// drag`) at the top of the window. App-region hijacks clicks
					// before they reach React, regardless of z-index. We're well
					// clear of it on the right edge, but `no-drag` is belt-and-
					// suspenders so this can never bite again.
					WebkitAppRegion: 'no-drag',
				} as React.CSSProperties
			}
			onPointerDown={(e) => e.stopPropagation()}
			onWheel={(e) => e.stopPropagation()}
		>
			{renderToolButton('pen', PenLine, 'Draw', 'D')}
			{renderToolButton('eraser', Eraser, 'Erase', 'E')}
			{renderToolButton('pan', Move, 'Pan', 'P')}

			{divider}

			{renderToolButton('rect', Square, 'Square', 'S')}
			{renderToolButton('ellipse', Circle, 'Circle', 'C')}
			{renderToolButton('arrow', ArrowUpRight, 'Arrow', 'A')}
			{renderToolButton('text', Type, 'Text', 'T')}
			{renderToolButton('crop', Crop, 'Crop', 'R')}

			{/* Applying a crop is the one action that only exists inside a tool, so
			    its button rides along with the crop tool instead of sitting dead in
			    the toolbar the rest of the time. Always enabled: the crop tool opens
			    on an inset default frame, so there is always something to apply. */}
			{tool === 'crop' && (
				<HoverTooltip label="Apply crop" shortcut="Enter" theme={theme} placement="left">
					<GhostIconButton
						onClick={() => void onApplyCrop()}
						ariaLabel="Apply crop"
						padding={BUTTON_PADDING}
						color={theme.colors.accent}
						style={{ backgroundColor: `${theme.colors.accent}26` }}
					>
						<Scissors className={ICON_CLASS} />
					</GhostIconButton>
				</HoverTooltip>
			)}

			{divider}

			<HoverTooltip
				label="Undo"
				shortcut={formatShortcutKeys(['Meta', 'z'], '')}
				theme={theme}
				placement="left"
			>
				<GhostIconButton
					onClick={undo}
					ariaLabel="Undo"
					padding={BUTTON_PADDING}
					disabled={!canUndo}
					color={theme.colors.textMain}
				>
					<Undo2 className={ICON_CLASS} />
				</GhostIconButton>
			</HoverTooltip>

			<div ref={confirmWrapRef} style={{ position: 'relative' }}>
				<HoverTooltip label="Clear all" theme={theme} placement="left">
					<GhostIconButton
						onClick={() => {
							if (!hasDrawables) return;
							setConfirmingClear((v) => !v);
						}}
						ariaLabel="Clear all strokes"
						padding={BUTTON_PADDING}
						disabled={!hasDrawables}
						color={theme.colors.error}
					>
						<Trash2 className={ICON_CLASS} />
					</GhostIconButton>
				</HoverTooltip>
				{confirmingClear && (
					<div
						role="dialog"
						aria-label="Clear all strokes?"
						className="absolute mr-2 flex flex-col gap-2 rounded-md p-3 text-sm"
						style={{
							right: '100%',
							top: '50%',
							transform: 'translateY(-50%)',
							minWidth: 200,
							...elevatedSurfaceStyle(theme),
							color: theme.colors.textMain,
							zIndex: 1,
						}}
					>
						<div>Clear all strokes?</div>
						<div className="flex justify-end gap-2">
							<button
								type="button"
								onClick={() => setConfirmingClear(false)}
								className="px-2 py-1 rounded hover:bg-white/10 transition-colors"
								style={{ color: theme.colors.textDim }}
							>
								Cancel
							</button>
							<button
								type="button"
								onClick={handleConfirmClear}
								className="px-2 py-1 rounded transition-opacity hover:opacity-90"
								style={{
									backgroundColor: theme.colors.error,
									color: theme.colors.accentForeground,
								}}
							>
								Clear
							</button>
						</div>
					</div>
				)}
			</div>

			{divider}

			<div ref={colorWrapRef} style={{ position: 'relative' }}>
				<HoverTooltip
					label="Color"
					shortcut="1-8"
					theme={theme}
					placement="left"
					disabled={colorPickerOpen}
				>
					<button
						type="button"
						onClick={() => setColorPickerOpen((v) => !v)}
						aria-label="Current drawing color"
						aria-haspopup="true"
						aria-expanded={colorPickerOpen}
						className="rounded hover:bg-white/10 transition-colors cursor-pointer flex items-center justify-center"
						style={{ padding: 8, lineHeight: 0 }}
					>
						<span
							aria-hidden
							className="block w-5 h-5 rounded-full"
							style={{
								backgroundColor: currentColor,
								boxShadow: `inset 0 0 0 1px rgba(0, 0, 0, 0.25), 0 0 0 1px ${theme.colors.border}`,
							}}
						/>
					</button>
				</HoverTooltip>
				{colorPickerOpen && (
					<div
						role="listbox"
						aria-label="Drawing color"
						className="absolute flex flex-col gap-1.5 rounded-lg p-2"
						style={{
							right: '100%',
							top: '50%',
							transform: 'translateY(-50%)',
							marginRight: 8,
							...elevatedSurfaceStyle(theme),
							zIndex: 1,
						}}
					>
						{ANNOTATOR_PALETTE.map((color, index) => {
							const selected = currentColor.toLowerCase() === color.toLowerCase();
							const hotkey = String(index + 1);
							return (
								<button
									key={color}
									type="button"
									role="option"
									aria-selected={selected}
									onClick={() => {
										setCurrentColor(color);
										setColorPickerOpen(false);
									}}
									className="rounded-full transition-transform hover:scale-110 flex items-center justify-center text-xs-plus font-bold leading-none"
									style={{
										width: 22,
										height: 22,
										backgroundColor: color,
										color: readableTextOn('#ffffff', [color]),
										border: selected
											? `2px solid ${theme.colors.accent}`
											: `2px solid ${theme.colors.border}`,
										boxShadow: selected ? `0 0 0 2px ${theme.colors.accent}55` : undefined,
									}}
									aria-label={`Set color to ${color} (${hotkey})`}
								>
									{hotkey}
								</button>
							);
						})}
					</div>
				)}
			</div>

			<HoverTooltip label="Settings" theme={theme} placement="left">
				<GhostIconButton
					onClick={onToggleDrawer}
					ariaLabel="Drawing settings"
					padding={BUTTON_PADDING}
					color={drawerOpen ? theme.colors.accent : theme.colors.textMain}
					style={drawerOpen ? { backgroundColor: `${theme.colors.accent}26` } : undefined}
				>
					<SlidersHorizontal className={ICON_CLASS} />
				</GhostIconButton>
			</HoverTooltip>

			<HoverTooltip
				label="Copy"
				shortcut={formatShortcutKeys(['Meta', 'c'], '')}
				theme={theme}
				placement="left"
			>
				<GhostIconButton
					onClick={() => void handleCopy()}
					ariaLabel="Copy to clipboard"
					padding={BUTTON_PADDING}
					color={theme.colors.textMain}
				>
					<Copy className={ICON_CLASS} />
				</GhostIconButton>
			</HoverTooltip>

			<HoverTooltip
				label="Save"
				shortcut={formatShortcutKeys(['Meta', 's'], '')}
				theme={theme}
				placement="left"
			>
				<GhostIconButton
					onClick={handleSave}
					ariaLabel="Save"
					padding={BUTTON_PADDING}
					color={theme.colors.success}
				>
					<Check className={ICON_CLASS} />
				</GhostIconButton>
			</HoverTooltip>

			<HoverTooltip label="Cancel" shortcut="Esc" theme={theme} placement="left">
				<GhostIconButton
					onClick={onCancel}
					ariaLabel="Cancel"
					padding={BUTTON_PADDING}
					color={theme.colors.textDim}
				>
					<X className={ICON_CLASS} />
				</GhostIconButton>
			</HoverTooltip>
		</div>,
		document.body
	);
});

export default AnnotatorToolbar;
