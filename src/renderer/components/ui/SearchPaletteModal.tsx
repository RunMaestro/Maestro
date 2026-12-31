/**
 * SearchPaletteModal - Canonical search/command palette dialog built on `<Modal>`.
 *
 * Unifies the palette chrome across QuickActionsModal, TabSwitcherModal,
 * FileSearchModal, and HeadingPalette:
 * - Headerless `<Modal>` with `phoneFullscreen` and `bgActivity` surface
 * - Standard search input header with icon, optional right-side controls,
 *   optional keyboard shortcut hint, and EscCloseButton (or custom header)
 * - Optional subHeader slot (mode pills, category filters, summary strip)
 * - Scrollable body children + optional footer slot
 */

import React, { type ReactNode, type RefObject } from 'react';
import { Search } from 'lucide-react';
import type { Shortcut, Theme } from '../../types';
import type { ModalResizeKey, ModalSize } from '../../utils/modalSizing';
import { ShortcutHint } from './ShortcutHint';
import { usePhoneLayout } from '../../hooks/ui/useViewportBreakpoint';
import { Modal } from './Modal';
import { EscCloseButton } from './EscCloseButton';

export interface SearchPaletteModalProps {
	theme: Theme;
	/** Accessible dialog label and modal-layer name. */
	title: string;
	priority: number;
	onClose: () => void;
	onEscape?: () => void;
	/** Render into `document.body` (e.g. when opened inside MainPanel). */
	portal?: boolean;
	/** Close when clicking backdrop. Defaults to false. */
	closeOnBackdropClick?: boolean;
	/** z-index override (defaults to Modal's 9999). */
	zIndex?: number;
	/** Surface token. Defaults to 'bgActivity'. */
	surfaceColor?: 'bgSidebar' | 'bgActivity' | 'bgMain';
	/** Fill the viewport on phones. Defaults to true. */
	phoneFullscreen?: boolean;
	/** Persisted resize key; when omitted, uses fixed `width`/`maxHeight`. */
	resizeKey?: ModalResizeKey;
	defaultSize?: Partial<ModalSize>;
	minSize?: Partial<ModalSize>;
	width?: number;
	maxHeight?: string;
	/** Ref attached to the inner modal card. */
	cardRef?: React.Ref<HTMLDivElement>;
	/** Ref to receive initial focus on desktop, and on phones with `focusOnPhone`. */
	initialFocusRef?: RefObject<HTMLElement>;
	/**
	 * Focus the search field on phones too, which raises the on-screen keyboard.
	 * Defaults to false, so the list is what a phone user sees first. The opener
	 * must use `openWithSoftKeyboard()` in the tap, or iOS keeps the keyboard down.
	 */
	focusOnPhone?: boolean;
	cardClassName?: string;
	cardTestId?: string;
	/** Replace the default search input bar (e.g. QuickActionsSearchBar). */
	customSearchBar?: ReactNode;
	/** Controlled search query (used when `customSearchBar` is omitted). */
	query?: string;
	onQueryChange?: (value: string) => void;
	onInputKeyDown?: (e: React.KeyboardEvent<HTMLInputElement>) => void;
	placeholder?: string;
	inputRef?: RefObject<HTMLInputElement>;
	inputClassName?: string;
	inputTestId?: string;
	spellCheck?: boolean;
	/** Icon before the search input. Defaults to Lucide `<Search>`. */
	searchIcon?: ReactNode;
	/** Extra controls rendered right of the input, before shortcut & EscCloseButton. */
	headerRight?: ReactNode;
	/** Optional shortcut hint rendered next to EscCloseButton. */
	shortcut?: Shortcut;
	/** Hide the shortcut hint (e.g. on phone layouts). */
	hideShortcut?: boolean;
	/** Optional strip rendered between the search bar and the results body. */
	subHeader?: ReactNode;
	/** Main scrollable palette body. */
	children: ReactNode;
	/** Optional footer bar rendered beneath the body. */
	paletteFooter?: ReactNode;
}

export function SearchPaletteModal({
	theme,
	title,
	priority,
	onClose,
	onEscape,
	portal = false,
	closeOnBackdropClick = false,
	zIndex,
	surfaceColor = 'bgActivity',
	phoneFullscreen = true,
	resizeKey,
	defaultSize,
	minSize,
	width = 600,
	maxHeight = '80vh',
	cardRef,
	initialFocusRef,
	focusOnPhone = false,
	cardClassName = '',
	cardTestId,
	customSearchBar,
	query = '',
	onQueryChange,
	onInputKeyDown,
	placeholder = 'Search...',
	inputRef,
	inputClassName = 'flex-1 min-w-0 bg-transparent outline-none text-lg placeholder-opacity-50',
	inputTestId,
	spellCheck,
	searchIcon,
	headerRight,
	shortcut,
	hideShortcut = false,
	subHeader,
	children,
	paletteFooter,
}: SearchPaletteModalProps) {
	const isPhone = usePhoneLayout();
	const effectiveFocusRef = isPhone && !focusOnPhone ? undefined : (initialFocusRef ?? inputRef);

	return (
		<Modal
			theme={theme}
			title={title}
			priority={priority}
			onClose={onClose}
			onEscape={onEscape}
			portal={portal}
			closeOnBackdropClick={closeOnBackdropClick}
			zIndex={zIndex}
			showHeader={false}
			phoneFullscreen={phoneFullscreen}
			surfaceColor={surfaceColor}
			resizeKey={resizeKey}
			defaultSize={defaultSize}
			minSize={minSize}
			width={width}
			maxHeight={maxHeight}
			initialFocusRef={effectiveFocusRef}
			cardRef={cardRef}
			cardClassName={`rounded-xl select-none outline-none ${cardClassName}`}
			cardTestId={cardTestId}
			contentClassName="flex-1 flex flex-col min-h-0 overflow-hidden"
		>
			{customSearchBar ?? (
				<div
					className="p-4 border-b flex items-center gap-3 shrink-0"
					style={{ borderColor: theme.colors.border }}
				>
					{searchIcon ?? (
						<Search className="w-5 h-5 shrink-0" style={{ color: theme.colors.textDim }} />
					)}
					<input
						ref={inputRef}
						className={inputClassName}
						placeholder={placeholder}
						style={{ color: theme.colors.textMain }}
						value={query}
						onChange={(e) => onQueryChange?.(e.target.value)}
						onKeyDown={onInputKeyDown}
						spellCheck={spellCheck}
						data-testid={inputTestId}
					/>
					<div className="flex items-center gap-2 shrink-0">
						{headerRight}
						{shortcut && !hideShortcut && <ShortcutHint theme={theme} keys={shortcut.keys} />}
						<EscCloseButton theme={theme} onClose={onClose} />
					</div>
				</div>
			)}

			{subHeader}
			{children}
			{paletteFooter}
		</Modal>
	);
}
