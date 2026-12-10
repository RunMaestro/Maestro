/**
 * Paste classification shared by the composers. An image paste is intercepted,
 * and each composer decides what to do with it. A text paste loses only the
 * blank lines around it (`pasteTextWithoutBlankLineEdges()` in
 * `src/renderer/utils/pasteText.ts`); it is never fully trimmed, because
 * dictation tools (Scribe's append_trailing_space) add a trailing space on
 * purpose.
 */

/** Whether a paste carries an image. */
export function clipboardHasImage(data: DataTransfer): boolean {
	return Array.from(data.items).some((item) => item.type.startsWith('image/'));
}
