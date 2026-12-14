/**
 * Draw an Auto Run programme as a PNG.
 *
 * The one drawing of the image: "Save as image" in the modal and
 * `maestro-cli autorun programme --output` (through the desktop bridge) both
 * call `renderAutoRunProgrammeImage()`. The image prints every act; only the
 * on-screen modal scrolls a long list.
 */

import type { AutoRunProgramme } from '../../../shared/autoRunProgramme';
import { loadImageElement } from '../../utils/loadImage';
import { fitCanvasText, wrapCanvasText } from '../../utils/canvasText';
import {
	PROGRAMME_COLORS as C,
	PROGRAMME_KICKER,
	PROGRAMME_SERIF,
	PROGRAMME_STAGE_ART,
	PROGRAMME_STAGE_ART_SIZE,
} from './programmeStyle';

/** CSS-pixel width of the image; the PNG is `scale` times that. */
const WIDTH = 760;
const MARGIN = 18;
const INNER = 28;
const ROW_HEIGHT = 58;

function font(size: number, opts: { italic?: boolean; bold?: boolean } = {}): string {
	return `${opts.italic ? 'italic ' : ''}${opts.bold ? '600 ' : ''}${size}px ${PROGRAMME_SERIF}`;
}

/** Height the image needs, so the canvas is sized before anything is drawn. */
function measureHeight(programme: AutoRunProgramme, artHeight: number): number {
	let y = INNER + artHeight; // art
	y += 44 + 54 + 34 + 26; // kicker, title, subtitle, gap
	y += programme.acts.length * ROW_HEIGHT;
	if (programme.omittedActs > 0) y += 30;
	if (programme.undoneLine) y += 64;
	else y += 18;
	y += 78; // footer
	return y + INNER;
}

/**
 * Render the programme and return it as a PNG data URL.
 *
 * @param scale - Device pixels per CSS pixel (2 = retina)
 */
export async function renderAutoRunProgrammeImage(
	programme: AutoRunProgramme,
	scale = 2
): Promise<string> {
	const art = await loadImageElement(PROGRAMME_STAGE_ART);
	// A webfont fallback that has not loaded would be measured as a system face.
	await document.fonts?.ready;

	const contentWidth = WIDTH - INNER * 2;
	const artHeight = Math.round(
		(contentWidth * PROGRAMME_STAGE_ART_SIZE.height) / PROGRAMME_STAGE_ART_SIZE.width
	);
	const height = measureHeight(programme, artHeight);

	const canvas = document.createElement('canvas');
	canvas.width = WIDTH * scale;
	canvas.height = height * scale;
	const ctx = canvas.getContext('2d');
	if (!ctx) throw new Error('Canvas 2D is not available');
	ctx.scale(scale, scale);

	// Paper and the gold double rule.
	ctx.fillStyle = C.paper;
	ctx.fillRect(0, 0, WIDTH, height);
	ctx.strokeStyle = C.rule;
	ctx.lineWidth = 2;
	ctx.strokeRect(MARGIN - 6, MARGIN - 6, WIDTH - (MARGIN - 6) * 2, height - (MARGIN - 6) * 2);
	ctx.lineWidth = 1;
	ctx.strokeRect(MARGIN, MARGIN, WIDTH - MARGIN * 2, height - MARGIN * 2);

	ctx.drawImage(art, INNER, INNER, contentWidth, artHeight);
	ctx.strokeStyle = C.rule;
	ctx.strokeRect(INNER, INNER, contentWidth, artHeight);

	const centerX = WIDTH / 2;
	let y = INNER + artHeight;
	ctx.textAlign = 'center';
	ctx.textBaseline = 'alphabetic';

	y += 44;
	ctx.fillStyle = C.ink;
	ctx.font = font(22, { italic: true });
	ctx.fillText(PROGRAMME_KICKER, centerX, y);

	y += 54;
	ctx.fillStyle = C.title;
	ctx.font = font(46, { bold: true });
	ctx.fillText(fitCanvasText(ctx, programme.title, contentWidth - 24), centerX, y);

	y += 34;
	ctx.fillStyle = C.ink;
	ctx.font = font(20);
	ctx.fillText(programme.subtitle, centerX, y);
	y += 26;

	// Acts.
	const left = INNER + 24;
	const right = WIDTH - INNER - 24;
	const tallyWidth = 110;
	const timeRight = right - tallyWidth - 16;
	const nameLeft = left + 62;
	for (const act of programme.acts) {
		const baseline = y + ROW_HEIGHT / 2 + 9;
		ctx.textAlign = 'left';
		ctx.fillStyle = C.numeral;
		ctx.font = font(26, { bold: true });
		ctx.fillText(act.numeral, left, baseline);

		ctx.fillStyle = C.ink;
		ctx.font = font(25);
		ctx.fillText(fitCanvasText(ctx, act.name, timeRight - 80 - nameLeft), nameLeft, baseline);

		ctx.textAlign = 'right';
		ctx.fillStyle = C.caption;
		ctx.font = font(19, { italic: true });
		ctx.fillText(act.time, timeRight, baseline);

		ctx.fillStyle = C.ink;
		ctx.font = font(25);
		ctx.fillText(act.tally, right, baseline);

		y += ROW_HEIGHT;
		ctx.strokeStyle = C.rule;
		ctx.globalAlpha = 0.55;
		ctx.beginPath();
		ctx.moveTo(left, y + 0.5);
		ctx.lineTo(right, y + 0.5);
		ctx.stroke();
		ctx.globalAlpha = 1;
	}

	ctx.textAlign = 'center';
	if (programme.omittedActs > 0) {
		y += 26;
		ctx.fillStyle = C.caption;
		ctx.font = font(17, { italic: true });
		ctx.fillText(
			`and ${programme.omittedActs} more ${programme.omittedActs === 1 ? 'act' : 'acts'}`,
			centerX,
			y
		);
		y += 4;
	}

	if (programme.undoneLine) {
		ctx.fillStyle = C.undone;
		ctx.font = font(20, { italic: true });
		const lines = wrapCanvasText(ctx, programme.undoneLine, contentWidth - 40, 2);
		y += 34;
		lines.forEach((line, i) => ctx.fillText(line, centerX, y + i * 24));
		y += 30;
	} else {
		y += 18;
	}

	// Footer: Conductor, Running time, Box office (when the cost is known).
	const columns: Array<[string, string]> = [
		['Conductor', programme.conductor],
		['Running time', programme.runningTime],
	];
	if (programme.boxOffice) columns.push(['Box office', programme.boxOffice]);
	const columnWidth = (right - left) / columns.length;
	columns.forEach(([label, value], i) => {
		const x = left + columnWidth * i + columnWidth / 2;
		ctx.fillStyle = C.caption;
		ctx.font = font(17, { italic: true });
		ctx.fillText(label, x, y + 26);
		ctx.fillStyle = C.ink;
		ctx.font = font(27);
		ctx.fillText(fitCanvasText(ctx, value, columnWidth - 12), x, y + 60);
	});

	return canvas.toDataURL('image/png');
}
