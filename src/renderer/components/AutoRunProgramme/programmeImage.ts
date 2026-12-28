/**
 * Draw an Auto Run programme as a PNG.
 *
 * The one drawing of the image: "Save as image" in the modal and
 * `maestro-cli autorun programme --output` (through the desktop bridge) both
 * call `renderAutoRunProgrammeImage()`. It follows the modal's layout (the
 * runmaestro.ai playbill), status banner first, and prints every act and every
 * note; only the on-screen modal scrolls a long sheet.
 */

import {
	programmeAgentLine,
	programmeHeadline,
	type AutoRunProgramme,
} from '../../../shared/autoRunProgramme';
import { loadImageElement } from '../../utils/loadImage';
import { fitCanvasText, wrapCanvasText } from '../../utils/canvasText';
import {
	PROGRAMME_BANNER_FILLS,
	PROGRAMME_BANNER_INK,
	PROGRAMME_COLOPHON,
	PROGRAMME_KICKER,
	PROGRAMME_MONO,
	PROGRAMME_NOTES_HEADING,
	PROGRAMME_SERIF,
	PROGRAMME_SMALL_CAPS_TRACKING,
	PROGRAMME_STAGE_ART,
	PROGRAMME_STAGE_ART_SIZE,
	PROGRAMME_STRONG_WEIGHT,
	PROGRAMME_TEXT_WEIGHT,
	PROGRAMME_WEBFONT,
	programmeFooter,
	programmeSubLine,
	type ProgrammeStock,
} from './programmeStyle';

/** CSS-pixel width of the image; the PNG is `scale` times that. */
const WIDTH = 760;
/** The gilt border's inset, and the hairline's inside it. */
const GILT_INSET = 12;
const HAIRLINE_INSET = 18;
/** Left and right edge of the printed matter. */
const INNER = 46;
/** The status banner, with and without the line naming the agent. */
const BANNER_HEIGHT = 86;
const BANNER_HEIGHT_NO_AGENT = 60;
/** The stage band under the banner: short, so the banner leads. */
const ART_HEIGHT = 90;
/** The footer's small provider line under the Conductor. */
const FOOTER_DETAIL_HEIGHT = 20;
const ROW_HEIGHT = 46;
const NOTE_LINE_HEIGHT = 29;
const UNDONE_LINE_HEIGHT = 25;

type Face = 'serif' | 'mono';

/** A canvas font at the weight the modal sets that face in, unless one is given. */
function font(face: Face, size: number, opts: { italic?: boolean; weight?: number } = {}): string {
	const weight =
		opts.weight ?? (face === 'serif' ? PROGRAMME_TEXT_WEIGHT : PROGRAMME_STRONG_WEIGHT);
	return `${opts.italic ? 'italic ' : ''}${weight} ${size}px ${face === 'serif' ? PROGRAMME_SERIF : PROGRAMME_MONO}`;
}

/** The small print's tracking at a size, in px: the modal's em spacing. */
function tracking(size: number): number {
	return size * PROGRAMME_SMALL_CAPS_TRACKING;
}

/** Mono small print at `size`, tracked as the modal tracks it. */
function smallCaps(size: number): [string, number] {
	return [font('mono', size), tracking(size)];
}

function bannerHeight(programme: AutoRunProgramme): number {
	return programmeAgentLine(programme) ? BANNER_HEIGHT : BANNER_HEIGHT_NO_AGENT;
}

/** Set the font, and the tracking the playbill's small print uses (0 for body text). */
function setType(ctx: CanvasRenderingContext2D, value: string, spacingPx = 0): void {
	ctx.font = value;
	ctx.letterSpacing = `${spacingPx}px`;
}

interface NoteLayout {
	label?: string;
	labelWidth: number;
	lines: string[];
}

interface Layout {
	height: number;
	notes: NoteLayout[];
	undoneLines: string[];
}

const NOTE_LABEL_TYPE = (): [string, number] => smallCaps(14);
const NOTE_TEXT_TYPE = (): [string, number] => [font('serif', 19), 0];
const UNDONE_TYPE = (): [string, number] => [font('serif', 17), 0];

/** Measure everything that wraps, so the canvas is sized before anything is drawn. */
function layout(ctx: CanvasRenderingContext2D, programme: AutoRunProgramme): Layout {
	const textWidth = WIDTH - INNER * 2;
	const notes: NoteLayout[] = programme.notes.map((note) => {
		let labelWidth = 0;
		if (note.act) {
			setType(ctx, ...NOTE_LABEL_TYPE());
			labelWidth = ctx.measureText(note.act.toUpperCase()).width + 10;
		}
		setType(ctx, ...NOTE_TEXT_TYPE());
		return {
			...(note.act ? { label: note.act.toUpperCase() } : {}),
			labelWidth,
			lines: wrapCanvasText(ctx, note.text, textWidth, Number.POSITIVE_INFINITY, labelWidth),
		};
	});
	setType(ctx, ...UNDONE_TYPE());
	const undoneLines = programme.undoneLine
		? wrapCanvasText(ctx, programme.undoneLine, textWidth, 3)
		: [];

	let y = HAIRLINE_INSET + 22 + bannerHeight(programme) + 12 + ART_HEIGHT; // banner, art
	y += 36 + 46 + 30 + 24; // kicker, title, sub line, double rule
	y += programme.acts.length * ROW_HEIGHT;
	if (programme.omittedActs > 0) y += 30;
	if (notes.length > 0) {
		y += 44; // heading and its rule
		for (const note of notes) y += note.lines.length * NOTE_LINE_HEIGHT + 10;
	}
	if (undoneLines.length > 0) y += 14 + undoneLines.length * UNDONE_LINE_HEIGHT;
	y += 24 + 70; // footer rule, labels and values
	if (programmeFooter(programme).some((column) => column.detail)) y += FOOTER_DETAIL_HEIGHT;
	y += 40; // colophon
	return { height: y + HAIRLINE_INSET + 6, notes, undoneLines };
}

/** A horizontal line `width` px thick at `y`. */
function rule(ctx: CanvasRenderingContext2D, y: number, width: number, color: string): void {
	ctx.fillStyle = color;
	ctx.fillRect(INNER, y, WIDTH - INNER * 2, width);
}

/**
 * Render the programme and return it as a PNG data URL.
 *
 * @param C - The card stock to print on (`programmeStock(theme)`)
 * @param scale - Device pixels per CSS pixel (2 = retina)
 */
export async function renderAutoRunProgrammeImage(
	programme: AutoRunProgramme,
	C: ProgrammeStock,
	scale = 2
): Promise<string> {
	const art = await loadImageElement(PROGRAMME_STAGE_ART);
	// A canvas does not wait for a webfont: one that no element has used yet
	// (a CLI save with the modal closed) would be measured and drawn as Georgia.
	// If the load fails, Georgia is still a good sheet, so the save goes on.
	await document.fonts
		?.load(`${PROGRAMME_TEXT_WEIGHT} 18px ${PROGRAMME_WEBFONT}`)
		.catch(() => undefined);

	const canvas = document.createElement('canvas');
	const ctx = canvas.getContext('2d');
	if (!ctx) throw new Error('Canvas 2D is not available');
	const { height, notes, undoneLines } = layout(ctx, programme);
	// Sizing the canvas resets the context, so every font is set again below.
	canvas.width = WIDTH * scale;
	canvas.height = height * scale;
	ctx.scale(scale, scale);

	// Card stock: the base, its deeper edge, and the sheen at the top.
	const edge = ctx.createLinearGradient(0, 0, WIDTH, 0);
	edge.addColorStop(0, C.paper);
	edge.addColorStop(0.7, C.paper);
	edge.addColorStop(1, C.paperDeep);
	ctx.fillStyle = edge;
	ctx.fillRect(0, 0, WIDTH, height);
	const sheen = ctx.createRadialGradient(WIDTH / 2, 0, 0, WIDTH / 2, 0, WIDTH * 0.7);
	sheen.addColorStop(0, C.sheen);
	sheen.addColorStop(1, C.sheenEnd);
	ctx.fillStyle = sheen;
	ctx.fillRect(0, 0, WIDTH, height);

	// The gilt border and the hairline inside it.
	ctx.strokeStyle = C.gilt;
	ctx.lineWidth = 2;
	ctx.strokeRect(GILT_INSET, GILT_INSET, WIDTH - GILT_INSET * 2, height - GILT_INSET * 2);
	ctx.strokeStyle = C.rule;
	ctx.lineWidth = 1;
	ctx.strokeRect(
		HAIRLINE_INSET + 0.5,
		HAIRLINE_INSET + 0.5,
		WIDTH - HAIRLINE_INSET * 2 - 1,
		height - HAIRLINE_INSET * 2 - 1
	);

	// The status banner: how the run ended, and the agent that ran it.
	const contentWidth = WIDTH - INNER * 2;
	const centerX = WIDTH / 2;
	let y = HAIRLINE_INSET + 22;
	const banner = bannerHeight(programme);
	const agentLine = programmeAgentLine(programme);
	ctx.fillStyle = PROGRAMME_BANNER_FILLS[programme.outcome];
	ctx.fillRect(INNER, y, contentWidth, banner);
	ctx.textAlign = 'center';
	ctx.textBaseline = 'alphabetic';
	ctx.fillStyle = PROGRAMME_BANNER_INK;
	setType(ctx, font('serif', 28, { weight: 700 }), 28 * 0.08);
	ctx.fillText(
		fitCanvasText(ctx, programmeHeadline(programme).toUpperCase(), contentWidth - 32),
		centerX,
		y + 40
	);
	if (agentLine) {
		setType(ctx, font('serif', 19));
		ctx.fillText(fitCanvasText(ctx, agentLine, contentWidth - 32), centerX, y + 68);
	}
	y += banner + 12;

	// The stage, cropped to a band the way the modal's `object-cover` does.
	const sourceHeight = (PROGRAMME_STAGE_ART_SIZE.width * ART_HEIGHT) / contentWidth;
	ctx.drawImage(
		art,
		0,
		Math.max(0, (PROGRAMME_STAGE_ART_SIZE.height - sourceHeight) / 2),
		PROGRAMME_STAGE_ART_SIZE.width,
		Math.min(sourceHeight, PROGRAMME_STAGE_ART_SIZE.height),
		INNER,
		y,
		contentWidth,
		ART_HEIGHT
	);
	ctx.strokeStyle = C.rule;
	ctx.strokeRect(INNER + 0.5, y + 0.5, contentWidth - 1, ART_HEIGHT - 1);
	y += ART_HEIGHT;

	// The head.
	ctx.textAlign = 'center';
	y += 36;
	ctx.fillStyle = C.inkSoft;
	setType(ctx, ...smallCaps(14));
	ctx.fillText(PROGRAMME_KICKER.toUpperCase(), centerX, y);

	y += 46;
	ctx.fillStyle = C.ink;
	setType(ctx, font('serif', 34, { weight: PROGRAMME_STRONG_WEIGHT }), 1.5);
	ctx.fillText(fitCanvasText(ctx, programme.title.toUpperCase(), contentWidth - 16), centerX, y);

	y += 30;
	ctx.fillStyle = C.inkSoft;
	setType(ctx, ...smallCaps(15));
	ctx.fillText(
		fitCanvasText(ctx, programmeSubLine(programme).toUpperCase(), contentWidth),
		centerX,
		y
	);

	y += 16;
	rule(ctx, y, 2, C.ink);
	rule(ctx, y + 6, 1, C.ink);
	y += 8;

	// The running order: numeral, name, leader dots, time, tally.
	const left = INNER;
	const right = WIDTH - INNER;
	const tallyWidth = 88;
	const nameLeft = left + 50;
	for (const act of programme.acts) {
		const baseline = y + ROW_HEIGHT - 14;
		ctx.textAlign = 'left';
		ctx.fillStyle = C.inkSoft;
		setType(ctx, ...smallCaps(15));
		ctx.fillText(act.numeral, left, baseline);

		ctx.textAlign = 'right';
		ctx.fillStyle = act.finished ? C.ink : C.rust;
		setType(ctx, font('mono', 16));
		ctx.fillText(act.tally, right, baseline);

		ctx.fillStyle = C.inkSoft;
		setType(ctx, font('mono', 15));
		const timeRight = right - tallyWidth;
		ctx.fillText(act.time, timeRight, baseline);
		const timeLeft = timeRight - ctx.measureText(act.time).width;

		ctx.textAlign = 'left';
		ctx.fillStyle = C.ink;
		setType(ctx, font('serif', 21));
		const name = fitCanvasText(ctx, act.name, timeLeft - 40 - nameLeft);
		ctx.fillText(name, nameLeft, baseline);
		const nameRight = nameLeft + ctx.measureText(name).width;

		// Leader dots out to the time, as on a real running order.
		ctx.fillStyle = C.rule;
		for (let x = nameRight + 10; x < timeLeft - 10; x += 6) {
			ctx.fillRect(x, baseline - 5, 2, 2);
		}
		y += ROW_HEIGHT;
	}

	if (programme.omittedActs > 0) {
		ctx.textAlign = 'center';
		ctx.fillStyle = C.inkSoft;
		setType(ctx, font('serif', 16, { italic: true }));
		ctx.fillText(
			`and ${programme.omittedActs} more ${programme.omittedActs === 1 ? 'act' : 'acts'}`,
			centerX,
			y + 22
		);
		y += 30;
	}

	// Programme Notes.
	ctx.textAlign = 'left';
	if (notes.length > 0) {
		y += 26;
		ctx.fillStyle = C.inkSoft;
		setType(ctx, ...smallCaps(15));
		ctx.fillText(PROGRAMME_NOTES_HEADING.toUpperCase(), left, y);
		rule(ctx, y + 8, 1, C.ink);
		y += 18;
		for (const note of notes) {
			note.lines.forEach((line, index) => {
				const baseline = y + NOTE_LINE_HEIGHT * (index + 1) - 7;
				let x = left;
				if (index === 0 && note.label) {
					ctx.fillStyle = C.rust;
					setType(ctx, ...NOTE_LABEL_TYPE());
					ctx.fillText(note.label, x, baseline);
					x += note.labelWidth;
				}
				ctx.fillStyle = C.ink;
				setType(ctx, ...NOTE_TEXT_TYPE());
				ctx.fillText(line, x, baseline);
			});
			y += note.lines.length * NOTE_LINE_HEIGHT + 10;
		}
	}

	if (undoneLines.length > 0) {
		y += 14;
		ctx.fillStyle = C.rust;
		setType(ctx, ...UNDONE_TYPE());
		undoneLines.forEach((line, index) => {
			ctx.fillText(line, left, y + UNDONE_LINE_HEIGHT * (index + 1) - 6);
		});
		y += undoneLines.length * UNDONE_LINE_HEIGHT;
	}

	// Footer: Conductor (the agent, its provider under it), Running time, Box
	// office (when the cost is known).
	y += 20;
	rule(ctx, y, 1, C.rule);
	const columns = programmeFooter(programme);
	const columnWidth = (right - left) / columns.length;
	ctx.textAlign = 'center';
	columns.forEach(({ label, value, detail }, index) => {
		const x = left + columnWidth * index + columnWidth / 2;
		ctx.fillStyle = C.inkSoft;
		setType(ctx, ...smallCaps(14));
		ctx.fillText(label.toUpperCase(), x, y + 28);
		ctx.fillStyle = C.ink;
		setType(ctx, font('serif', 24));
		ctx.fillText(fitCanvasText(ctx, value, columnWidth - 12), x, y + 60);
		if (detail) {
			ctx.fillStyle = C.inkSoft;
			setType(ctx, ...smallCaps(13));
			ctx.fillText(fitCanvasText(ctx, detail.toUpperCase(), columnWidth - 12), x, y + 80);
		}
	});
	y += 74;
	if (columns.some((column) => column.detail)) y += FOOTER_DETAIL_HEIGHT;

	ctx.fillStyle = C.inkSoft;
	setType(ctx, ...smallCaps(12));
	ctx.fillText(PROGRAMME_COLOPHON.toUpperCase(), centerX, y + 26);

	return canvas.toDataURL('image/png');
}
