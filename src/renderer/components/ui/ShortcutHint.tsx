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
 * Both shapes draw the chord with `ShortcutKeys` (re-exported here): one
 * accent-tinted cap per key, held on one line. It is the one look a chord has
 * anywhere it is drawn as UI (menu rows, tooltips, the command palette), so a
 * user learns to spot a shortcut by its color. Reach for it directly wherever
 * a chord is shown without a ShortcutHint around it, e.g. HoverTooltip.
 *
 * A `row` can also carry a `trailing` control at its right end (the model
 * dropdown's Refresh). The row is then drawn even without a chord, and only
 * the chord carries `data-shortcut-hint`, so a phone hides the dead key but
 * keeps the control.
 */

import type { ReactNode } from 'react';
import type { Theme } from '../../types';
import { formatShortcutKeys } from '../../utils/shortcutFormatter';
import { ShortcutKeys, toShortcutChords, type ShortcutChords } from './ShortcutKeys';

export { ShortcutKeys, toShortcutChords } from './ShortcutKeys';
export type { ShortcutChords, ShortcutKeysProps } from './ShortcutKeys';

export interface ShortcutHintProps {
	theme: Theme;
	/** Chord to display, e.g. `['Meta', 'Shift', 'r']`. Empty renders nothing. */
	keys: string[];
	/** Optional text before the chord, e.g. `"Try:"`. */
	label?: string;
	/** `chip` for an inline key-cap, `row` for a pinned dropdown header. */
	variant?: 'chip' | 'row';
	/** Key-cap size. `sm` suits a one-line menu row, `md` a two-line one. */
	size?: 'sm' | 'md';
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

	const labelText = label ? (
		<span className="text-2xs" style={{ color: theme.colors.textDim }}>
			{label}{' '}
		</span>
	) : null;

	// A row with a trailing control (the model dropdown's Refresh) is drawn even
	// without a chord. Only the chord carries `data-shortcut-hint`, so a phone
	// hides the dead key but keeps the control.
	if (variant === 'row' && trailing) {
		return (
			<div
				className={`flex items-center gap-2 px-3 py-1 whitespace-nowrap border-b select-none ${className}`}
				style={{ backgroundColor: theme.colors.bgActivity, borderColor: theme.colors.border }}
			>
				{hasKeys && (
					<span className="inline-flex items-center gap-1.5" data-shortcut-hint="">
						{labelText}
						<ShortcutKeys theme={theme} keys={keys} size={size} />
					</span>
				)}
				<span className="ml-auto flex items-center">{trailing}</span>
			</div>
		);
	}

	if (!hasKeys) return null;

	if (variant === 'row') {
		return (
			<div
				className={`flex items-center gap-1.5 px-3 py-1 whitespace-nowrap border-b select-none ${className}`}
				// Lets the phone action sheet (TabOverlayPortal) and the phone
				// stylesheet retire every chord badge at once: a phone has no
				// keyboard, so a badge there advertises a dead key.
				data-shortcut-hint=""
				style={{ backgroundColor: theme.colors.bgActivity, borderColor: theme.colors.border }}
			>
				{labelText}
				<ShortcutKeys theme={theme} keys={keys} size={size} />
			</div>
		);
	}

	return (
		<span
			className={`ml-auto inline-flex items-center gap-1.5 whitespace-nowrap shrink-0 ${className}`}
			// See the note on the `row` variant above - the phone stylesheet
			// hides every element carrying this attribute.
			data-shortcut-hint=""
		>
			{labelText}
			<ShortcutKeys theme={theme} keys={keys} size={size} />
		</span>
	);
}

/**
 * A shortcut as plain text, for a native `title=` where caps cannot be drawn:
 * a string as given, chords formatted and joined with "or".
 */
export function shortcutText(shortcut: string | ShortcutChords | undefined): string {
	if (!shortcut) return '';
	if (typeof shortcut === 'string') return shortcut;
	return toShortcutChords(shortcut)
		.map((chord) => formatShortcutKeys(chord))
		.join(' or ');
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
