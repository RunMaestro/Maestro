import { isMacOS } from '../../shared/platformDetection';

/**
 * Whether `event` is a CodeMirror-style `Mod` chord such as `Mod-d` or
 * `Shift-Mod-d`, with `Mod` = Cmd on macOS and Ctrl elsewhere. The chord must
 * match exactly: `Mod-d` is not satisfied by Cmd+Shift+D or Cmd+Option+D.
 *
 * For keydown handlers that sit outside CodeMirror's keymap (a window-level
 * listener, a `domEventHandlers` guard) and must agree with it about which
 * physical keys a chord means.
 */
export function matchesModChord(event: KeyboardEvent, chord: string): boolean {
	const parts = chord.split('-');
	const key = parts.pop() ?? '';
	const wantsShift = parts.includes('Shift');
	const mac = isMacOS();
	const mod = mac ? event.metaKey : event.ctrlKey;
	const other = mac ? event.ctrlKey : event.metaKey;
	return (
		mod &&
		!other &&
		!event.altKey &&
		event.shiftKey === wantsShift &&
		event.key.toLowerCase() === key.toLowerCase()
	);
}
