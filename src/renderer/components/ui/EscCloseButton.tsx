/**
 * EscCloseButton - the little "ESC" pill that closes a modal or a search bar.
 *
 * Every modal needs a graphical way out: keyboard shortcuts are unavailable
 * over remote desktop, on a tablet driving the web interface, or any time the
 * user is on a pointer-only surface. The ESC pill was previously copy-pasted as
 * an inert `<div>` in nine places, so it *looked* like the exit and did
 * nothing. This is the one implementation, and it is always a real button.
 *
 * It carries its own focus ring rather than relying on the browser default,
 * because it is the graphical exit: a control whose whole purpose is to be
 * reachable when the keyboard shortcut is not available has to be visibly
 * reachable BY keyboard too.
 *
 * Variants:
 *   - `inline` (default) sits in a flex row next to the search input.
 *   - `adornment` is absolutely positioned inside a `relative` input wrapper,
 *     matching the in-panel filter bars.
 *   - `close` is a modal header's way out for people who do not know the
 *     ESC pill means "close": a full-size X button with an "esc to close"
 *     hint beside it. Only the hint carries `data-shortcut-hint`, so a phone
 *     drops the dead key and keeps the X. `showHint={false}` draws the X alone,
 *     for a surface with no room for the hint.
 *
 * Usage:
 * ```tsx
 * <EscCloseButton theme={theme} onClose={onClose} />
 * <EscCloseButton theme={theme} onClose={clearFilter} variant="adornment" label="Clear filter (Esc)" />
 * <EscCloseButton theme={theme} onClose={onClose} variant="close" />
 * ```
 */

import { useState } from 'react';
import type { CSSProperties, MouseEvent } from 'react';
import { X } from 'lucide-react';
import type { Theme } from '../../types';
import { isCoarsePointer } from '../../utils/touch';
import { ShortcutKeys } from './ShortcutHint';

export interface EscCloseButtonProps {
	theme: Theme;
	/** Invoked on click. Should do exactly what pressing Escape does. */
	onClose: () => void;
	/** Layout variant. Defaults to 'inline'. */
	variant?: 'inline' | 'adornment' | 'close';
	/** Tooltip and accessible label. Defaults to 'Close (Esc)', or 'Close' for `close`. */
	label?: string;
	/** Extra class names appended after the variant classes (the button). */
	className?: string;
	/** `close` only: extra class names on the "esc to close" hint. */
	hintClassName?: string;
	/**
	 * `close` only: draw the "esc to close" hint beside the X. Defaults to true.
	 * Without it the X is the whole control, so `className` lands on the element
	 * the host lays out.
	 */
	showHint?: boolean;
	/**
	 * Draw no theme colors, so the host stylesheet paints the control (a surface
	 * with its own palette, such as the Did You Know gallery).
	 */
	unstyled?: boolean;
	/** Inline style overrides. */
	style?: CSSProperties;
	/** Test id for automated tests (the button). */
	testId?: string;
}

const VARIANT_CLASSES: Record<NonNullable<EscCloseButtonProps['variant']>, string> = {
	inline: '',
	adornment: 'absolute right-2 top-1/2 -translate-y-1/2',
	close: '',
};

export function EscCloseButton({
	theme,
	onClose,
	variant = 'inline',
	label,
	className = '',
	hintClassName = '',
	showHint = true,
	unstyled = false,
	style,
	testId,
}: EscCloseButtonProps) {
	const [hovered, setHovered] = useState(false);

	// Coarse pointers (phones/tablets, incl. web-desktop mobile) have no Escape
	// key, so the "ESC" keycap names a control the user does not have. Same
	// button, same handler - just an X glyph that reads as "close" there.
	const isTouch = isCoarsePointer();

	const handleClick = (e: MouseEvent<HTMLButtonElement>) => {
		// Search bars live inside clickable rows and draggable headers; the pill
		// must not double as a click on whatever is underneath it.
		e.stopPropagation();
		onClose();
	};

	const colors: CSSProperties = unstyled
		? {}
		: {
				backgroundColor: hovered ? theme.colors.border : theme.colors.bgMain,
				color: hovered ? theme.colors.textMain : theme.colors.textDim,
			};

	if (variant === 'close') {
		const closeButton = (
			<button
				type="button"
				onClick={handleClick}
				onMouseDown={(e) => e.stopPropagation()}
				onMouseEnter={() => setHovered(true)}
				onMouseLeave={() => setHovered(false)}
				title={label ?? 'Close'}
				aria-label={label ?? 'Close'}
				aria-keyshortcuts="Escape"
				data-testid={testId}
				className={`inline-flex items-center justify-center rounded-md shrink-0 transition-colors cursor-pointer focus-visible:ring-2 ${
					isTouch ? 'h-10 w-10' : 'h-8 w-8'
				} ${className}`.trim()}
				style={{
					...colors,
					// Outlined so it reads as a button, not a stray glyph.
					...(unstyled ? {} : { border: `1px solid ${theme.colors.border}` }),
					...style,
				}}
			>
				<X className="w-5 h-5" aria-hidden />
			</button>
		);
		if (!showHint) return closeButton;
		return (
			<span className="inline-flex items-center gap-2 shrink-0">
				{/* Decorative for assistive tech: the button announces its key. */}
				<span
					className={`inline-flex items-center gap-1.5 whitespace-nowrap text-xs select-none ${hintClassName}`.trim()}
					style={unstyled ? undefined : { color: theme.colors.textDim }}
					data-shortcut-hint=""
					aria-hidden="true"
				>
					<ShortcutKeys theme={theme} keys={['Escape']} />
					to close
				</span>
				{closeButton}
			</span>
		);
	}

	return (
		<button
			type="button"
			onClick={handleClick}
			onMouseDown={(e) => e.stopPropagation()}
			onMouseEnter={() => setHovered(true)}
			onMouseLeave={() => setHovered(false)}
			title={label ?? 'Close (Esc)'}
			aria-label={label ?? 'Close (Esc)'}
			data-testid={testId}
			className={`${VARIANT_CLASSES[variant]} ${
				isTouch ? 'p-1.5' : 'px-2 py-0.5'
			} rounded text-xs font-bold shrink-0 transition-colors cursor-pointer focus-visible:ring-2 ${className}`.trim()}
			style={{ ...colors, ...style }}
		>
			{isTouch ? <X className="w-4 h-4" /> : 'ESC'}
		</button>
	);
}

export default EscCloseButton;
