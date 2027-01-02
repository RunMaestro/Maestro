/**
 * ContextMenu - Canonical floating context and anchored-dropdown menu primitives.
 *
 * Unifies:
 * - Portal mounting to `document.body` (escaping `overflow-hidden` / `isolate` ancestors)
 * - Viewport-clamped positioning via `useContextMenuPosition` (x/y) or `useAnchoredMenuPosition` (anchorRef)
 * - Escape key and outside-pointer dismissal (with optional `excludeRefs` for portaled flyouts)
 * - `elevatedSurfaceStyle(theme)` surface chrome and `ready` opacity fade-in guard
 * - Standard `<ContextMenuItem>`, `<ContextMenuDivider>`, `<ContextMenuFlyout>`, and `useFlyoutSubmenu`
 */

import React, {
	useEffect,
	useLayoutEffect,
	useRef,
	useState,
	type ReactNode,
	type RefObject,
} from 'react';
import { createPortal } from 'react-dom';
import type { Theme } from '../../types';
import { useClickOutside } from '../../hooks/ui/useClickOutside';
import { useEventListener } from '../../hooks/utils/useEventListener';
import { useContextMenuPosition } from '../../hooks/ui/useContextMenuPosition';
import {
	useAnchoredMenuPosition,
	type AnchoredMenuOptions,
} from '../../hooks/ui/useAnchoredMenuPosition';
import { elevatedSurfaceStyle, getElevatedSurfaceColors } from '../../utils/elevatedSurface';
import { readableTextOn } from '../../../shared/colorContrast';
import { nextMenuRow } from '../../utils/menuFocus';

/** Grace period before a flyout closes, so the pointer can cross the gap. */
const FLYOUT_CLOSE_DELAY_MS = 300;

const MENU_ROW = 'button:not(:disabled)';

interface ContextMenuCommonProps {
	theme: Theme;
	onDismiss: () => void;
	/** Additional refs (e.g. portaled flyouts) that count as inside the menu for outside-click dismissal. */
	excludeRefs?: readonly RefObject<HTMLElement | null>[];
	/** Render into `document.body` via createPortal. Defaults to true. */
	portal?: boolean;
	/** Render a transparent click-away backdrop beneath the menu. Defaults to false. */
	backdrop?: boolean;
	/** CSS z-index for the menu container. Defaults to 10000. */
	zIndex?: number;
	/** Minimum menu width. Defaults to '10rem'. */
	minWidth?: string;
	/** Additional class names on the menu container. */
	className?: string;
	/** Additional inline styles merged onto the menu container. */
	style?: React.CSSProperties;
	/** Optional data-testid on the menu container. */
	testId?: string;
	/** Focus the first row on open, walk rows with the arrow keys, and return focus. */
	focusOnOpen?: boolean;
	children: ReactNode;
}

export type ContextMenuProps =
	| (ContextMenuCommonProps & {
			x: number;
			y: number;
			/** Remeasure when expanding inline submenus changes menu dimensions. */
			contentKey?: unknown;
			anchorRef?: never;
			anchorOptions?: never;
	  })
	| (ContextMenuCommonProps & {
			anchorRef: RefObject<HTMLElement | null>;
			anchorOptions?: number | AnchoredMenuOptions;
			x?: never;
			y?: never;
			contentKey?: never;
	  });

interface ContextMenuSurfaceProps extends ContextMenuCommonProps {
	menuRef: RefObject<HTMLDivElement>;
	left: number;
	top: number;
	maxHeight: number;
	ready: boolean;
}

function ContextMenuSurface({
	theme,
	onDismiss,
	excludeRefs,
	portal = true,
	backdrop = false,
	zIndex = 10000,
	minWidth = '10rem',
	className = 'py-1 rounded-md whitespace-nowrap',
	style,
	testId,
	focusOnOpen,
	children,
	menuRef,
	left,
	top,
	maxHeight,
	ready,
}: ContextMenuSurfaceProps) {
	const onDismissRef = useRef(onDismiss);
	onDismissRef.current = onDismiss;

	const clickOutsideRefs = excludeRefs ? [menuRef, ...excludeRefs] : menuRef;
	useClickOutside(clickOutsideRefs, () => onDismissRef.current());

	useEventListener(
		'keydown',
		(e) => {
			if ((e as KeyboardEvent).key === 'Escape') {
				onDismissRef.current();
			}
		},
		{ target: document }
	);

	// Layout effects clean up while the menu is still attached, so focus can be
	// handed back only when the menu still holds it.
	useLayoutEffect(() => {
		if (!focusOnOpen) return;
		const opener = document.activeElement as HTMLElement | null;
		const menu = menuRef.current;
		menu?.querySelector<HTMLElement>(MENU_ROW)?.focus({ preventScroll: true });
		return () => {
			if (menu?.contains(document.activeElement)) opener?.focus({ preventScroll: true });
		};
	}, [focusOnOpen]);

	const handleKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
		// Escape dismisses from the document listener above.
		if (e.key === 'Escape') return;
		// The Left Bar's own arrow and Enter handling must not see these keys.
		e.stopPropagation();
		if (e.key === 'Tab') {
			e.preventDefault();
			onDismiss();
			return;
		}
		const rows = Array.from(e.currentTarget.querySelectorAll<HTMLElement>(MENU_ROW));
		const next = nextMenuRow(e.key, rows.indexOf(e.target as HTMLElement), rows.length);
		if (next < 0) return;
		e.preventDefault();
		rows[next].focus();
	};

	const content = (
		<>
			{backdrop && (
				<div
					className="fixed inset-0"
					style={{ zIndex: Math.max(0, zIndex - 1) }}
					onClick={onDismiss}
					onContextMenu={(e) => {
						e.preventDefault();
						onDismiss();
					}}
				/>
			)}
			<div
				ref={menuRef}
				className={`fixed max-w-[calc(100vw-16px)] ${className}`}
				style={{
					left,
					top,
					zIndex,
					maxHeight,
					overflowY: 'auto',
					opacity: ready ? 1 : 0,
					...elevatedSurfaceStyle(theme),
					minWidth,
					...style,
				}}
				onKeyDown={focusOnOpen ? handleKeyDown : undefined}
				onMouseDown={(e) => e.stopPropagation()}
				onClick={(e) => e.stopPropagation()}
				data-testid={testId}
			>
				{children}
			</div>
		</>
	);

	return portal ? createPortal(content, document.body) : content;
}

function PointContextMenu(props: Extract<ContextMenuProps, { x: number; y: number }>) {
	const { x, y, contentKey, ...rest } = props;
	const menuRef = useRef<HTMLDivElement>(null);
	const position = useContextMenuPosition(menuRef, x, y, 8, contentKey);
	return <ContextMenuSurface {...rest} menuRef={menuRef} {...position} />;
}

function AnchoredContextMenu(
	props: Extract<ContextMenuProps, { anchorRef: RefObject<HTMLElement | null> }>
) {
	const { anchorRef, anchorOptions, ...rest } = props;
	const menuRef = useRef<HTMLDivElement>(null);
	const position = useAnchoredMenuPosition(menuRef, anchorRef, anchorOptions);
	return <ContextMenuSurface {...rest} menuRef={menuRef} {...position} />;
}

export function ContextMenu(props: ContextMenuProps) {
	if ('anchorRef' in props && props.anchorRef !== undefined) {
		return <AnchoredContextMenu {...props} />;
	}
	return <PointContextMenu {...(props as Extract<ContextMenuProps, { x: number; y: number }>)} />;
}

export interface ContextMenuItemProps {
	theme: Theme;
	icon?: ReactNode;
	label?: ReactNode;
	children?: ReactNode;
	onClick?: (e: React.MouseEvent<HTMLButtonElement>) => void;
	tone?: 'default' | 'accent' | 'danger' | 'muted';
	/** Indented submenu item (`pl-8 pr-3`). */
	indent?: boolean;
	/** Row padding style: 'default' (`px-3 py-1.5`) or 'padded' (`px-2 py-1.5 rounded`). */
	variant?: 'default' | 'padded';
	disabled?: boolean;
	title?: string;
	testId?: string;
	ariaExpanded?: boolean;
	ariaHasPopup?: React.AriaAttributes['aria-haspopup'];
	className?: string;
	style?: React.CSSProperties;
}

export function ContextMenuItem({
	theme,
	icon,
	label,
	children,
	onClick,
	tone = 'default',
	indent = false,
	variant = 'default',
	disabled = false,
	title,
	testId,
	ariaExpanded,
	ariaHasPopup,
	className = '',
	style,
}: ContextMenuItemProps) {
	const color =
		tone === 'accent'
			? theme.colors.accent
			: tone === 'danger'
				? readableTextOn(theme.colors.error, [
						getElevatedSurfaceColors(theme.colors).background,
						theme.colors.bgSidebar,
					])
				: tone === 'muted'
					? theme.colors.textDim
					: theme.colors.textMain;

	const paddingClass =
		variant === 'padded' ? 'px-2 py-1.5 rounded' : indent ? 'pl-8 pr-3 py-1.5' : 'px-3 py-1.5';
	const hoverClass =
		tone === 'danger' ? 'hover:bg-[var(--bg-sidebar)]' : 'hover:bg-[var(--bg-hover-wash)]';

	return (
		<button
			type="button"
			disabled={disabled}
			title={title}
			aria-expanded={ariaExpanded}
			aria-haspopup={ariaHasPopup}
			onClick={onClick}
			data-testid={testId}
			className={`w-full text-left text-xs transition-colors flex items-center gap-2 disabled:opacity-40 disabled:cursor-default disabled:hover:bg-transparent ${paddingClass} ${hoverClass} ${className}`}
			style={{ color, ...style }}
		>
			{icon}
			{label}
			{children}
		</button>
	);
}

export interface ContextMenuDividerProps {
	theme: Theme;
	className?: string;
}

export function ContextMenuDivider({ theme, className = '' }: ContextMenuDividerProps) {
	return (
		<div className={`my-1 border-t ${className}`} style={{ borderColor: theme.colors.border }} />
	);
}

/**
 * Hover/focus open state for a nested context-menu flyout submenu, with a grace
 * timeout so the pointer can cross the gap from the parent row into the flyout.
 */
export function useFlyoutSubmenu() {
	const anchorRef = useRef<HTMLDivElement>(null);
	const flyoutRef = useRef<HTMLDivElement>(null);
	const timeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
	const [show, setShow] = useState(false);

	useEffect(() => {
		return () => {
			if (timeoutRef.current) {
				clearTimeout(timeoutRef.current);
				timeoutRef.current = null;
			}
		};
	}, []);

	const open = () => {
		if (timeoutRef.current) {
			clearTimeout(timeoutRef.current);
			timeoutRef.current = null;
		}
		setShow(true);
	};

	const scheduleClose = () => {
		if (timeoutRef.current) clearTimeout(timeoutRef.current);
		timeoutRef.current = setTimeout(() => {
			setShow(false);
			timeoutRef.current = null;
		}, FLYOUT_CLOSE_DELAY_MS);
	};

	// A pending close timer is dropped too, so it cannot fire after a reopen.
	const close = () => {
		if (timeoutRef.current) {
			clearTimeout(timeoutRef.current);
			timeoutRef.current = null;
		}
		setShow(false);
	};

	return { anchorRef, flyoutRef, show, open, scheduleClose, close };
}

export interface ContextMenuFlyoutProps {
	/** The menu row the flyout hangs off. */
	anchorRef: RefObject<HTMLDivElement>;
	/** The flyout panel itself; the parent menu excludes it from click-outside. */
	flyoutRef: RefObject<HTMLDivElement>;
	theme: Theme;
	/** Keep the flyout open while the pointer or focus is inside it. */
	onKeepOpen: () => void;
	/** Start the close timer when the pointer or focus leaves it. */
	onScheduleClose: () => void;
	/** CSS z-index. Defaults to 60. */
	zIndex?: number;
	minWidth?: string;
	testId?: string;
	children: ReactNode;
}

/**
 * A nested submenu panel, portaled to `document.body` and positioned beside its row.
 */
export function ContextMenuFlyout({
	anchorRef,
	flyoutRef,
	theme,
	onKeepOpen,
	onScheduleClose,
	zIndex = 60,
	minWidth = '8.75rem',
	testId = 'session-context-flyout',
	children,
}: ContextMenuFlyoutProps) {
	const { left, top, maxHeight, ready } = useAnchoredMenuPosition(flyoutRef, anchorRef, {
		gap: 4,
		placement: 'right',
		flip: true,
	});

	return createPortal(
		<div
			ref={flyoutRef}
			data-testid={testId}
			className="fixed max-w-[calc(100vw-16px)] py-1 rounded-md whitespace-nowrap"
			style={{
				left,
				top,
				zIndex,
				maxHeight,
				overflowY: 'auto',
				opacity: ready ? 1 : 0,
				...elevatedSurfaceStyle(theme),
				minWidth,
			}}
			onMouseEnter={onKeepOpen}
			onMouseLeave={onScheduleClose}
			onFocus={onKeepOpen}
			onBlur={onScheduleClose}
		>
			{children}
		</div>,
		document.body
	);
}
