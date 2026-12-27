/**
 * ShortcutKeys - a keyboard chord drawn as one key per cap.
 *
 * This is the one look a chord has anywhere it is drawn as UI (menu rows,
 * tooltips, help tables, recorder buttons, the command palette), so a user
 * learns to spot a shortcut by its accent color.
 *
 * This is only the drawing. To advertise a shortcut beside the control that
 * fires it, use `ShortcutHint`, which wraps this. For a key the user is not
 * reading from a binding (a legend's '↑', a pressable key), use `Keycap`. A
 * chord inside a `title=`, a placeholder, or an error sentence stays text:
 * `formatShortcutKeys()` or `shortcutText()`.
 */

import { Fragment } from 'react';
import { isReadableOn, readableTextOn, transparentize } from '../../../shared/colorContrast';
import type { Theme } from '../../types';
import { formatShortcutKeys } from '../../utils/shortcutFormatter';

/**
 * One chord (`['Meta', 'k']`), or several chords that do the same thing
 * (`[['Escape'], ['Meta', 'w']]`), drawn "esc or ⌘ W".
 */
export type ShortcutChords = string[] | string[][];

/** The chords in `keys`, without empty ones. */
export function toShortcutChords(keys: ShortcutChords | undefined): string[][] {
	if (!keys || keys.length === 0) return [];
	const chords = Array.isArray(keys[0]) ? (keys as string[][]) : [keys as string[]];
	return chords.filter((chord) => chord.length > 0);
}

/**
 * macOS cap faces that read better as a word than as the formatter's glyph.
 * The escape glyph (⎋) and the visible-space glyph (␣) are correct but few
 * people recognize them on a key. Other platforms already spell them out.
 */
const MAC_CAP_WORDS: Record<string, string> = { Escape: 'esc', Esc: 'esc', Space: 'space' };

function capFace(key: string, mac: boolean): string {
	// One key at a time through the chord formatter, so a cap reads exactly as
	// that key does in a formatted chord.
	return (mac && MAC_CAP_WORDS[key]) || formatShortcutKeys([key]);
}

export interface ShortcutKeysProps {
	theme: Theme;
	/** Raw key names, as in the shortcut maps. Empty renders nothing. */
	keys: ShortcutChords;
	/** `sm` for menu rows and tooltips, `md` for a reference list. */
	size?: 'sm' | 'md';
	/**
	 * The caps sit on an accent-filled surface (a selected palette row): draw
	 * them in the accent's foreground color, or accent caps vanish into it.
	 */
	onAccent?: boolean;
	className?: string;
}

// Use an opaque tint so a hover wash behind the cap cannot change its contrast.
function capStyle(ink: string, surface: string, onAccent: boolean) {
	const tint = transparentize(ink, surface, 0.1);
	// Keep selected keys the same polarity as the label even on midtone accents.
	const backgroundColor = onAccent && !isReadableOn(ink, [tint]) ? surface : tint;
	return {
		color: readableTextOn(ink, [backgroundColor]),
		backgroundColor,
		border: `1px solid ${ink}55`,
		// A lip along the bottom edge reads as a key, not a badge.
		boxShadow: `0 1px 0 ${ink}55`,
	};
}

const capsByPalette = new WeakMap<
	Theme['colors'],
	Record<'normal' | 'selected', ReturnType<typeof capStyle>>
>();

/**
 * A chord as a cluster of small accent-tinted key caps that never wraps.
 *
 * The text content is still the formatted chord (`⌘ ⇧ K`, `Ctrl+Shift+K`):
 * macOS separates caps with an invisible no-break space, Windows and Linux
 * with a visible `+`. Copying or reading the text gives what a user would type.
 */
export function ShortcutKeys({
	theme,
	keys,
	size = 'sm',
	onAccent = false,
	className = '',
}: ShortcutKeysProps) {
	const chords = toShortcutChords(keys);
	if (chords.length === 0) return null;
	// Follow the formatter's convention rather than probing the platform a
	// second way: it is the one source of how a chord reads (`⌘` and spaces on
	// macOS, `Ctrl` and `+` elsewhere), so the caps always match it.
	const mac = formatShortcutKeys(['Meta']) === '⌘';
	const { colors } = theme;
	let caps = capsByPalette.get(colors);
	if (!caps) {
		caps = {
			normal: capStyle(colors.accent, colors.bgMain, false),
			selected: capStyle(colors.accentForeground, colors.accent, true),
		};
		capsByPalette.set(colors, caps);
	}
	const style = onAccent ? caps.selected : caps.normal;
	const separatorColor = onAccent ? style.color : colors.textMain;
	const capSize =
		size === 'md'
			? 'min-w-[22px] h-[22px] px-1.5 text-xs rounded-[5px]'
			: 'min-w-[18px] h-[18px] px-1 text-[11px] rounded-[4px]';
	return (
		<span
			className={`inline-flex items-center gap-1.5 whitespace-nowrap shrink-0 select-none ${className}`.trim()}
			data-shortcut-hint=""
			// The raw chord(s), platform-independent: what tests and tooling key on.
			data-shortcut-keys={chords.map((chord) => chord.join('+')).join(' | ')}
		>
			{chords.map((chord, chordIndex) => (
				// Chords and keys are fixed, caller-authored lists: index is stable.
				<Fragment key={chordIndex}>
					{chordIndex > 0 && (
						<span className="text-2xs" style={{ color: separatorColor }}>
							{' or '}
						</span>
					)}
					<span className="inline-flex items-center gap-[3px]">
						{chord.map((key, keyIndex) => (
							<Fragment key={keyIndex}>
								{keyIndex > 0 &&
									(mac ? (
										<span className="sr-only">{'\u00A0'}</span>
									) : (
										<span className="text-2xs" style={{ color: separatorColor }}>
											+
										</span>
									))}
								<kbd
									className={`inline-flex shrink-0 items-center justify-center font-sans font-semibold leading-none ${capSize}`}
									style={style}
								>
									{capFace(key, mac)}
								</kbd>
							</Fragment>
						))}
					</span>
				</Fragment>
			))}
		</span>
	);
}

export default ShortcutKeys;
