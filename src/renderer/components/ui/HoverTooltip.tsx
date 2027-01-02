/**
 * HoverTooltip - Instant, styled, viewport-aware hover tooltip.
 *
 * Wraps a single trigger element (typically a toolbar icon button) and renders
 * a portaled tooltip on hover. Positions below the trigger by default, flipping
 * above when the bottom of the viewport is too close. Horizontally clamped so
 * tooltips on the right-most buttons stay on-screen.
 *
 * Replaces the native `title=` attribute, which is slow to appear, unstyled,
 * and clipped by ancestors with `overflow:hidden`.
 */

import { useState, useRef, useLayoutEffect, type ReactNode, type CSSProperties } from 'react';
import { createPortal } from 'react-dom';
import type { Theme } from '../../types';
import { elevatedSurfaceStyle } from '../../utils/elevatedSurface';
import { ShortcutKeys, type ShortcutChords } from './ShortcutKeys';

export interface HoverTooltipProps {
	/** Main label rendered in the tooltip. */
	label: ReactNode;
	/**
	 * The chord that fires the control, drawn as key caps after the label.
	 * Pass raw key names (`['Meta', 'k']`, or alternatives
	 * `[['Escape'], ['Meta', 'w']]`) so each key gets its own cap; a string is
	 * one cap (a single key such as `'Esc'` or `'V'`).
	 */
	shortcut?: string | ShortcutChords;
	/** Single trigger element (button, link, etc.). */
	children: ReactNode;
	theme: Theme;
	/** Skip rendering the tooltip entirely. */
	disabled?: boolean;
	/**
	 * Hide the tooltip and keep the trigger mounted. For a trigger whose tooltip
	 * comes and goes with state: `disabled` drops the wrapper, which remounts the
	 * trigger and loses its keyboard focus.
	 */
	suppressed?: boolean;
	/**
	 * Where the tooltip sits relative to the trigger. `"vertical"` (default)
	 * prefers below and flips above; `"left"` sits to the left and flips right
	 * when there's no room - the right placement for a vertical, right-edge
	 * toolbar where below/above would overlap neighboring buttons.
	 */
	placement?: 'vertical' | 'left';
	/**
	 * Only show the tooltip when the trigger's content is actually clipped
	 * (`scrollWidth > clientWidth`), measured live on hover. Lets a truncating
	 * label (e.g. an ellipsised filename) reveal its full text on hover without
	 * showing a redundant tooltip when the text already fits. Pair with a
	 * `triggerClassName` that carries the truncation (`truncate`), so the trigger
	 * span is the element being measured.
	 */
	onlyWhenTruncated?: boolean;
	/**
	 * Classes for the trigger wrapper span. Defaults to `inline-flex`. Override to
	 * make the wrapper participate in a flex layout (e.g. `truncate min-w-0 flex-1`)
	 * when the trigger itself is the truncating element.
	 */
	triggerClassName?: string;
	/** Inline style for the trigger wrapper span (e.g. dynamic text color). */
	triggerStyle?: CSSProperties;
	/**
	 * Cap the tooltip's width in pixels. Labels always wrap when they would exceed
	 * the available viewport; this prop can impose a narrower wrapping boundary.
	 */
	maxWidth?: number;
	/**
	 * Stacking order for the portaled tooltip. The default sits with menus and
	 * tooltips inside a modal; a trigger on a surface that outranks modals (the
	 * voice HUD) must pass its own layer from `Z_LAYERS`, or the tooltip draws
	 * BEHIND the button it describes.
	 */
	zIndex?: number;
	/** Also open while keyboard focus is inside the trigger. On by default. */
	openOnFocus?: boolean;
	/**
	 * Dismiss as soon as the trigger is clicked, the way a native `title=` does.
	 * Set it on a button that opens or folds a surface: the pointer may never
	 * leave the trigger (a tap never does), so the tooltip would otherwise stay
	 * painted over what the click opened.
	 */
	closeOnClick?: boolean;
	/** `id` for the tooltip element, so the trigger can point `aria-describedby` at it. */
	tooltipId?: string;
}

const VIEWPORT_MARGIN = 8;
const TRIGGER_GAP = 6;

export function HoverTooltip({
	label,
	shortcut,
	children,
	theme,
	disabled,
	suppressed = false,
	placement = 'vertical',
	onlyWhenTruncated = false,
	triggerClassName = 'inline-flex',
	triggerStyle,
	maxWidth,
	zIndex = 10000,
	openOnFocus = true,
	closeOnClick = false,
	tooltipId,
}: HoverTooltipProps) {
	// Callers pass the chord as an array literal, so the measuring effect keys
	// on its contents rather than on a new identity every render.
	const shortcutId = shortcut === undefined ? '' : JSON.stringify(shortcut);
	const triggerRef = useRef<HTMLSpanElement>(null);
	const tooltipRef = useRef<HTMLDivElement>(null);
	const [hovered, setOpen] = useState(false);
	const open = hovered && !suppressed;
	const [pos, setPos] = useState<{ left: number; top: number } | null>(null);

	const handleEnter = () => {
		// When gated on truncation, measure the trigger live on hover and skip
		// opening if its content already fits. >1px guards against sub-pixel
		// rounding falsely reading as overflow.
		if (onlyWhenTruncated) {
			const el = triggerRef.current;
			if (el && el.scrollWidth - el.clientWidth <= 1) return;
		}
		setOpen(true);
	};

	useLayoutEffect(() => {
		if (!open || !triggerRef.current || !tooltipRef.current) {
			setPos(null);
			return;
		}
		const trigger = triggerRef.current.getBoundingClientRect();
		const tip = tooltipRef.current.getBoundingClientRect();
		const viewportW = window.innerWidth;
		const viewportH = window.innerHeight;

		if (placement === 'left') {
			// Sit to the left; flip to the right if there isn't room.
			let left = trigger.left - TRIGGER_GAP - tip.width;
			if (left < VIEWPORT_MARGIN) {
				left = Math.min(viewportW - tip.width - VIEWPORT_MARGIN, trigger.right + TRIGGER_GAP);
			}
			// Center vertically on the trigger, then clamp to the viewport.
			let top = trigger.top + trigger.height / 2 - tip.height / 2;
			if (top + tip.height + VIEWPORT_MARGIN > viewportH) {
				top = viewportH - tip.height - VIEWPORT_MARGIN;
			}
			if (top < VIEWPORT_MARGIN) top = VIEWPORT_MARGIN;
			setPos({ left, top });
			return;
		}

		// Prefer below; flip above if there isn't room below.
		let top = trigger.bottom + TRIGGER_GAP;
		if (top + tip.height + VIEWPORT_MARGIN > viewportH) {
			top = Math.max(VIEWPORT_MARGIN, trigger.top - TRIGGER_GAP - tip.height);
		}

		// Center horizontally on the trigger, then clamp to the viewport so
		// right-edge buttons don't push the tooltip off-screen.
		let left = trigger.left + trigger.width / 2 - tip.width / 2;
		if (left + tip.width + VIEWPORT_MARGIN > viewportW) {
			left = viewportW - tip.width - VIEWPORT_MARGIN;
		}
		if (left < VIEWPORT_MARGIN) left = VIEWPORT_MARGIN;

		setPos({ left, top });
	}, [open, label, shortcutId, placement, maxWidth]);

	if (disabled || !label) {
		return <>{children}</>;
	}

	const portalTarget = typeof document !== 'undefined' ? document.body : null;

	return (
		<>
			<span
				ref={triggerRef}
				className={triggerClassName}
				style={triggerStyle}
				onMouseEnter={handleEnter}
				onMouseLeave={() => setOpen(false)}
				onClick={closeOnClick ? () => setOpen(false) : undefined}
				onFocus={openOnFocus ? handleEnter : undefined}
				onBlur={openOnFocus ? () => setOpen(false) : undefined}
			>
				{children}
			</span>
			{open &&
				portalTarget &&
				createPortal(
					<div
						ref={tooltipRef}
						id={tooltipId}
						role="tooltip"
						className={`fixed px-2 py-1 rounded text-xs-plus pointer-events-none shadow-lg flex gap-2 ${
							maxWidth ? 'items-start leading-snug' : 'items-center'
						}`}
						style={{
							left: pos?.left ?? -9999,
							top: pos?.top ?? -9999,
							// Every tooltip must fit between the viewport margins. maxWidth
							// can request a narrower cap, but never a wider one.
							maxWidth:
								typeof window === 'undefined'
									? maxWidth
									: Math.min(
											maxWidth ?? Number.POSITIVE_INFINITY,
											Math.max(0, window.innerWidth - VIEWPORT_MARGIN * 2)
										),
							zIndex,
							...elevatedSurfaceStyle(theme),
							color: theme.colors.textMain,
							opacity: pos ? 1 : 0,
							transition: 'opacity 80ms ease-out',
						}}
					>
						<span className="min-w-0 break-words">{label}</span>
						{shortcut && (
							// Never shrinks: a wrapping label column must not squeeze the
							// chord into a vertical stack of keys.
							<ShortcutKeys
								theme={theme}
								keys={typeof shortcut === 'string' ? [shortcut] : shortcut}
							/>
						)}
					</div>,
					portalTarget
				)}
		</>
	);
}

export default HoverTooltip;
