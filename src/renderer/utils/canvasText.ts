/**
 * Text layout for canvas-drawn images (share cards, the Auto Run programme,
 * the Document Graph). Measures with the context's CURRENT font, so set
 * `ctx.font` before calling.
 */

/**
 * Word-wrap `text` to `maxWidth` pixels. With `maxLines`, stops there and ends
 * the last line in `...` when text was left over. `firstLineIndent` narrows
 * the first line only, for a run-in label drawn before it.
 */
export function wrapCanvasText(
	ctx: CanvasRenderingContext2D,
	text: string,
	maxWidth: number,
	maxLines: number = Number.POSITIVE_INFINITY,
	firstLineIndent = 0
): string[] {
	const words = text.split(' ');
	const lines: string[] = [];
	let currentLine = '';

	for (const word of words) {
		const testLine = currentLine ? `${currentLine} ${word}` : word;
		const width = lines.length === 0 ? maxWidth - firstLineIndent : maxWidth;
		if (ctx.measureText(testLine).width > width && currentLine) {
			lines.push(currentLine);
			currentLine = word;
			if (lines.length >= maxLines) break;
		} else {
			currentLine = testLine;
		}
	}

	if (currentLine && lines.length < maxLines) {
		lines.push(currentLine);
	}

	if (lines.length === maxLines && currentLine && !lines.includes(currentLine)) {
		const lastLine = lines[maxLines - 1];
		lines[maxLines - 1] = lastLine.slice(0, Math.max(0, lastLine.length - 3)) + '...';
	}

	return lines;
}

/** `text` cut to fit one line of `maxWidth` pixels, ending in `…` when cut. */
export function fitCanvasText(
	ctx: CanvasRenderingContext2D,
	text: string,
	maxWidth: number
): string {
	if (ctx.measureText(text).width <= maxWidth) return text;
	const cutAt = (end: number) => `${text.slice(0, end).trimEnd()}…`;
	// Search for the longest cut that fits. Stepping back one character at a time
	// measures a long text thousands of times.
	let fits = 0;
	let tooLong = text.length;
	while (tooLong - fits > 1) {
		const middle = Math.floor((fits + tooLong) / 2);
		if (ctx.measureText(cutAt(middle)).width <= maxWidth) fits = middle;
		else tooLong = middle;
	}
	return fits > 0 ? cutAt(fits) : '';
}
