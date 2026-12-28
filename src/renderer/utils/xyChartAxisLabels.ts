/**
 * Keep a mermaid `xychart` x-axis readable when its category labels collide.
 *
 * Mermaid lays bar-chart categories out horizontally and never checks whether
 * neighbours fit: fifteen benchmark names under a 700-unit chart print on top
 * of each other as one unreadable smear. It does support angled labels
 * (`xyChart.xAxis.labelRotation`, and it reserves the height they need), but
 * only when the author asks, and an agent writing a chart never does.
 *
 * So the renderer asks for them. `xyChartLabelRotation` reads mermaid's first
 * render, and when adjacent labels overlap it names an angle; the caller then
 * renders again with `withXyChartLabelRotation`. A chart whose labels fit costs
 * nothing extra and is drawn exactly as the author wrote it.
 *
 * Mermaid centers a rotated label on a point below its tick, so a short label
 * floats away from the axis while a long one hangs past it.
 * `anchorRotatedXyChartLabels` pins each label's end to its own tick instead,
 * which is how angled category axes are conventionally drawn.
 */

import { estimateLabelWidth, MONOSPACE_CHAR_WIDTH_RATIO } from './labelWidth';

/** Matches the diagram-type line of an `xychart` (or `xychart-beta`) source. */
const XYCHART_LINE = /^[ \t]*xychart(?:-beta)?\b/m;

/** Mermaid's default `xyChart.xAxis.labelFontSize`. */
const DEFAULT_LABEL_FONT_SIZE = 14;

/** Mermaid's default `xyChart.xAxis.labelPadding`. */
const LABEL_PADDING = 5;

/** Clear space wanted between neighbouring labels, as a fraction of the font size. */
const MIN_GAP_EM = 0.5;

/** Line pitch two parallel angled labels need so their glyphs do not touch. */
const LINE_PITCH_EM = 1.25;

/** First angle tried; steep enough to separate most category axes. */
const DIAGONAL_DEGREES = -45;

/** Fallback when even the diagonal is too tight: labels read bottom to top. */
const VERTICAL_DEGREES = -90;

const TRANSLATE = /translate\(\s*(-?[\d.]+)[\s,]+(-?[\d.]+)\s*\)/;
const ROTATE = /rotate\(\s*(-?[\d.]+)/;
const TICK_PATH = /^M\s*(-?[\d.]+)\s*,\s*(-?[\d.]+)\s*L\s*(-?[\d.]+)\s*,\s*(-?[\d.]+)/;

interface AxisLabel {
	x: number;
	width: number;
	fontSize: number;
}

function readAxisLabels(svg: ParentNode): AxisLabel[] {
	const labels: AxisLabel[] = [];
	for (const text of Array.from(svg.querySelectorAll('g.bottom-axis g.label text'))) {
		const translate = TRANSLATE.exec(text.getAttribute('transform') ?? '');
		if (!translate) continue;
		const fontSize = Number.parseFloat(text.getAttribute('font-size') ?? '');
		const size = Number.isFinite(fontSize) && fontSize > 0 ? fontSize : DEFAULT_LABEL_FONT_SIZE;
		labels.push({
			x: Number(translate[1]),
			width: estimateLabelWidth(text.textContent ?? '', {
				fontSizePx: size,
				charWidthRatio: MONOSPACE_CHAR_WIDTH_RATIO,
			}),
			fontSize: size,
		});
	}
	return labels.sort((a, b) => a.x - b.x);
}

/**
 * The angle (in degrees, mermaid's sign convention) an xychart's x-axis labels
 * need so they stop overlapping, or null when they already fit, the source is
 * not an xychart, or the author chose a rotation themselves.
 *
 * `source` is the mermaid text and `svg` its first render.
 */
export function xyChartLabelRotation(source: string, svg: string): number | null {
	if (!XYCHART_LINE.test(source) || /labelRotation/.test(source)) return null;

	const doc = new DOMParser().parseFromString(svg, 'text/html');
	const labels = readAxisLabels(doc);
	if (labels.length < 2) return null;

	let collides = false;
	let pitch = Infinity;
	for (let i = 1; i < labels.length; i += 1) {
		const prev = labels[i - 1];
		const next = labels[i];
		const spacing = next.x - prev.x;
		pitch = Math.min(pitch, spacing);
		const needed = (prev.width + next.width) / 2 + MIN_GAP_EM * next.fontSize;
		if (needed > spacing) collides = true;
	}
	if (!collides) return null;

	const fontSize = Math.max(...labels.map((label) => label.fontSize));
	const diagonalPitch = pitch * Math.sin(Math.abs((DIAGONAL_DEGREES * Math.PI) / 180));
	return diagonalPitch >= LINE_PITCH_EM * fontSize ? DIAGONAL_DEGREES : VERTICAL_DEGREES;
}

/**
 * `source` with an init directive setting the x-axis label rotation, placed on
 * the line before the diagram type so any front matter stays first. Mermaid
 * merges every init directive, so an author's own directive keeps its other
 * settings.
 */
export function withXyChartLabelRotation(source: string, degrees: number): string {
	const match = XYCHART_LINE.exec(source);
	if (!match) return source;
	const directive = `%%{init: {"xyChart": {"xAxis": {"labelRotation": ${degrees}}}}}%%\n`;
	return source.slice(0, match.index) + directive + source.slice(match.index);
}

/**
 * Pin each rotated x-axis label's end to its tick. Labels mermaid drew level,
 * and charts drawn without ticks (nothing to pin to), are left alone.
 *
 * Works on attributes only, so it runs before or after the SVG is in the page.
 * Returns the number of labels moved.
 */
export function anchorRotatedXyChartLabels(svg: Element): number {
	const ticks: { x: number; bottom: number }[] = [];
	for (const path of Array.from(svg.querySelectorAll('g.bottom-axis g.ticks path'))) {
		const match = TICK_PATH.exec(path.getAttribute('d') ?? '');
		if (match)
			ticks.push({ x: Number(match[1]), bottom: Math.max(Number(match[2]), Number(match[4])) });
	}

	const texts = Array.from(svg.querySelectorAll('g.bottom-axis g.label text'));
	if (texts.length === 0 || texts.length !== ticks.length) return 0;

	let moved = 0;
	texts.forEach((text, index) => {
		const rotate = ROTATE.exec(text.getAttribute('transform') ?? '');
		const degrees = rotate ? Number(rotate[1]) : 0;
		if (!degrees) return;

		const fontSize = Number.parseFloat(text.getAttribute('font-size') ?? '');
		const size = Number.isFinite(fontSize) && fontSize > 0 ? fontSize : DEFAULT_LABEL_FONT_SIZE;
		// The label's centre line passes through the anchor, so half its height
		// rises above it; drop the anchor by that much so no glyph reaches the tick.
		const halfHeightRise = (size / 2) * Math.abs(Math.cos((degrees * Math.PI) / 180));
		const tick = ticks[index];
		const y = tick.bottom + LABEL_PADDING + halfHeightRise;

		text.setAttribute('transform', `translate(${tick.x}, ${y}) rotate(${degrees})`);
		text.setAttribute('text-anchor', 'end');
		text.setAttribute('dominant-baseline', 'middle');
		moved += 1;
	});
	return moved;
}
