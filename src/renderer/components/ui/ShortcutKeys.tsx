/**
 * ShortcutKeys - a keyboard chord drawn as one key per cap.
 *
 * `⌘ ⇧ K` set as one dim monospace string is hard to read at menu size: the
 * modifier glyphs are thin, and nothing says where one key ends and the next
 * begins. Every surface that shows a chord as an element of its own (a menu
 * row, a help table, a recorder button) draws it through here.
 *
 * This is only the drawing. To advertise a shortcut beside the control that
 * fires it, use `ShortcutHint`, which wraps this and hides itself on a phone.
 * For a key the user is not reading from a binding ('Esc', '↑'), use `Keycap`.
 * A chord inside a `title=`, a placeholder, or an error sentence stays text:
 * `formatShortcutKeys()`.
 */

import { Fragment } from 'react';
import type { Theme } from '../../types';
import { formatKey } from '../../utils/shortcutFormatter';
import { Keycap, type KeycapSize } from './Keycap';

export interface ShortcutKeysProps {
	theme: Theme;
	/** Chord as bound, e.g. `['Meta', 'Shift', 'k']`. Empty renders nothing. */
	keys: readonly string[];
	size?: KeycapSize;
	className?: string;
}

export function ShortcutKeys({ theme, keys, size = 'md', className = '' }: ShortcutKeysProps) {
	if (keys.length === 0) return null;

	return (
		// Nested <kbd> is the HTML pattern for a chord: the outer element is the
		// whole input, each inner one a key.
		<kbd
			className={`inline-flex items-center gap-0.5 shrink-0 align-middle font-mono ${className}`.trim()}
		>
			{keys.map((key, index) => (
				<Fragment key={index}>
					{/* Flex layout does not draw this space. It keeps the keys apart
					    for a screen reader and in copied text. */}
					{index > 0 && ' '}
					<Keycap theme={theme} size={size}>
						{formatKey(key)}
					</Keycap>
				</Fragment>
			))}
		</kbd>
	);
}

export default ShortcutKeys;
