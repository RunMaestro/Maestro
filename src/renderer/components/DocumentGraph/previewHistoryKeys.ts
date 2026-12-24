/**
 * Which way a keystroke walks the in-graph preview's document history.
 *
 * Cmd/Ctrl+Left and Cmd/Ctrl+Right are the chords File Preview and browser tabs
 * use, so one habit works on every surface with a back/forward trail. The bare
 * arrows work here too, because the preview pane holds nothing to type into.
 */
export function previewHistoryStep(e: {
	key: string;
	altKey: boolean;
	shiftKey: boolean;
}): 'back' | 'forward' | null {
	if (e.altKey || e.shiftKey) return null;
	if (e.key === 'ArrowLeft') return 'back';
	if (e.key === 'ArrowRight') return 'forward';
	return null;
}
