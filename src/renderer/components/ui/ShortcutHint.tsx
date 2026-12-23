/**
 * ShortcutHint - the small key-cap chip that advertises a keyboard shortcut
 * next to the control it fires.
 *
 * Maestro is keyboard-first, so every clickable route to an action that also
 * has a chord should show that chord where the user is already looking. This
 * is the one component that draws it, in two shapes:
 *
 * - `chip` (default): a rounded key-cap for a menu row or a dropdown option
 *   list. Pushes itself to the end of a flex row with `ml-auto`, which is what
 *   the tab overlay menus want.
 * - `row`: a full-width, non-interactive header pinned above a dropdown's
 *   option list. It is a plain div - no button, no tabIndex - so it can never
 *   be reached by keyboard or clicked into the selection, and it sits OUTSIDE
 *   the scroll container so it stays put while the list scrolls.
 *
 * Both shapes carry `data-shortcut-hint`, which is how the phone stylesheet
 * and the phone action sheet retire every chord badge at once - a phone has no
 * keyboard, so a badge there advertises a dead key.
 *
 * Pass `keys` and the chord is formatted for the current platform; pass
 * `label` to prefix it ("Try:"). Rendering nothing when `keys` is empty is
 * deliberate: an action can ship unbound, and a blank key-cap advertises a
 * combo that does nothing.
 *
 * A `row` can also carry a `trailing` control at its right end (the model
 * dropdown's Refresh). The row is then drawn even without a chord, and only
 * the chord text carries `data-shortcut-hint`, so a phone hides the dead key
 * but keeps the control.
 */

import type { ReactNode } from 'react';
import type { Theme } from '../../types';
import { formatShortcutKeys } from '../../utils/shortcutFormatter';
import type { KeycapSize } from './Keycap';
import { ShortcutKeys } from './ShortcutKeys';

export interface ShortcutHintProps {
	theme: Theme;
	/** Chord to display, e.g. `['Meta', 'Shift', 'r']`. Empty renders nothing. */
	keys: string[];
	/** Optional text before the chord, e.g. `"Try:"`. */
	label?: string;
	/** `chip` for an inline key-cap, `row` for a pinned dropdown header. */
	variant?: 'chip' | 'row';
	/** Key-cap size. `sm` suits a one-line menu row, `md` a two-line one. */
	size?: KeycapSize;
	/** Extra classes merged onto the root. */
	className?: string;
	/** `row` only: a control pinned to the row's right end. */
	trailing?: ReactNode;
}

export function ShortcutHint({
	theme,
	keys,
	label,
	variant = 'chip',
	size = 'sm',
	className = '',
	trailing,
}: ShortcutHintProps) {
	const hasKeys = !!keys && keys.length > 0;
	if (!hasKeys && !(variant === 'row' && trailing)) return null;

	// `data-shortcut-hint` lets the phone stylesheet retire every chord badge at
	// once: a phone has no keyboard, so a badge there advertises a dead key.
	const chord = hasKeys && (
		<span
			className="inline-flex items-center gap-1.5 text-2xs whitespace-nowrap"
			data-shortcut-hint=""
			style={{ color: theme.colors.textDim }}
		>
			{label && <span>{label}</span>}
			<ShortcutKeys theme={theme} keys={keys} size={size} />
		</span>
	);

	if (variant === 'row') {
		return (
			<div
				className={`flex items-center gap-2 px-3 py-1 border-b select-none ${className}`}
				// Without a trailing control the row is nothing but the chord, so the
				// whole strip goes on a phone instead of leaving an empty bar.
				data-shortcut-hint={trailing ? undefined : ''}
				style={{
					backgroundColor: theme.colors.bgActivity,
					borderColor: theme.colors.border,
				}}
			>
				{chord}
				{trailing && <span className="ml-auto flex items-center">{trailing}</span>}
			</div>
		);
	}

	return (
		<span className={`ml-auto inline-flex shrink-0 ${className}`} data-shortcut-hint="">
			{chord}
		</span>
	);
}

/**
 * Tooltip-safe suffix for a `title=` attribute, e.g. `" (⇧⌘R)"`. Returns an
 * empty string when the action is unbound so callers can concatenate blindly:
 * `title={`Close tab${shortcutSuffix(keys)}`}`.
 */
export function shortcutSuffix(keys?: string[]): string {
	if (!keys || keys.length === 0) return '';
	return ` (${formatShortcutKeys(keys)})`;
}

export default ShortcutHint;
