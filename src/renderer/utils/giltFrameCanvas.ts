/**
 * The gilt frame painted on a canvas: the same sixteen pieces `<GiltFrame>`
 * lays out in CSS, for an image that has to carry its frame with it (the
 * achievement share card bakes it into the PNG, so what is copied or saved is
 * the framed picture the preview shows).
 *
 * Every count below is a grid unit of `scripts/cut-gilt-frame.py` (the frame
 * laid out at a 48px top rail), the same counts `GiltFrame.css` uses. Keep the
 * two in step: a piece drawn at another size here than there shows as a seam.
 */

import cornerTl from '../assets/gilt-frame/c-tl.webp';
import cornerTr from '../assets/gilt-frame/c-tr.webp';
import cornerBl from '../assets/gilt-frame/c-bl.webp';
import cornerBr from '../assets/gilt-frame/c-br.webp';
import edgeT from '../assets/gilt-frame/e-t.webp';
import edgeB from '../assets/gilt-frame/e-b.webp';
import edgeL from '../assets/gilt-frame/e-l.webp';
import edgeR from '../assets/gilt-frame/e-r.webp';
import railTa from '../assets/gilt-frame/r-t-a.webp';
import railTb from '../assets/gilt-frame/r-t-b.webp';
import railBa from '../assets/gilt-frame/r-b-a.webp';
import railBb from '../assets/gilt-frame/r-b-b.webp';
import railLa from '../assets/gilt-frame/r-l-a.webp';
import railLb from '../assets/gilt-frame/r-l-b.webp';
import railRa from '../assets/gilt-frame/r-r-a.webp';
import railRb from '../assets/gilt-frame/r-r-b.webp';
import { loadImageElement } from './loadImage';

const GILT_FRAME_PIECE_SRC = {
	'c-tl': cornerTl,
	'c-tr': cornerTr,
	'c-bl': cornerBl,
	'c-br': cornerBr,
	'e-t': edgeT,
	'e-b': edgeB,
	'e-l': edgeL,
	'e-r': edgeR,
	'r-t-a': railTa,
	'r-t-b': railTb,
	'r-b-a': railBa,
	'r-b-b': railBb,
	'r-l-a': railLa,
	'r-l-b': railLb,
	'r-r-a': railRa,
	'r-r-b': railRb,
} as const;

export type GiltFramePiece = keyof typeof GILT_FRAME_PIECE_SRC;
export type GiltFramePieceImages = Record<GiltFramePiece, CanvasImageSource>;

/** The unit counts of `GiltFrame.css`. */
const UNITS = {
	railTop: 48,
	railSide: 64,
	railBottom: 48,
	/** A rail tile's length along its edge (top and bottom, then the sides). */
	tileAcross: 8,
	tileDown: 11,
	top: { start: 98, ornament: 100, end: 104 },
	bottom: { start: 96, ornament: 104, end: 102 },
	side: { start: 70, ornament: 36, end: 70 },
	corners: {
		'c-tl': 98,
		'c-tr': 104,
		'c-bl': 96,
		'c-br': 102,
	},
	cornerHeight: 70,
} as const;

/** How far the frame reaches in from each side, px, for a top rail of `thickness`. */
export function giltFrameInsets(thickness: number) {
	const unit = thickness / UNITS.railTop;
	return {
		top: UNITS.railTop * unit,
		right: UNITS.railSide * unit,
		bottom: UNITS.railBottom * unit,
		left: UNITS.railSide * unit,
	};
}

export interface GiltFramePlacement {
	piece: GiltFramePiece;
	x: number;
	y: number;
	w: number;
	h: number;
}

/**
 * Where every piece of a frame `width` x `height` goes. Each edge runs
 * spacer, rail, ornament, rail, spacer; the two rails split what is left and
 * repeat their tile a whole number of times, as CSS `background-repeat: round`
 * does. Edges are snapped to the device pixel grid (`pixelRatio`) so two
 * pieces that meet share one boundary and leave no hairline between them.
 */
export function giltFrameLayout(
	width: number,
	height: number,
	thickness: number,
	pixelRatio = 1
): GiltFramePlacement[] {
	const unit = thickness / UNITS.railTop;
	const snap = (value: number) => Math.round(value * pixelRatio) / pixelRatio;
	const placements: GiltFramePlacement[] = [];
	const place = (piece: GiltFramePiece, x0: number, y0: number, x1: number, y1: number) => {
		const x = snap(x0);
		const y = snap(y0);
		placements.push({ piece, x, y, w: snap(x1) - x, h: snap(y1) - y });
	};

	/** One edge along its length: `at(start, end, piece)` places a run. */
	const edge = (
		length: number,
		counts: { start: number; ornament: number; end: number },
		tile: number,
		pieces: { ornament: GiltFramePiece; railA: GiltFramePiece; railB: GiltFramePiece },
		at: (piece: GiltFramePiece, from: number, to: number) => void
	) => {
		const start = counts.start * unit;
		const ornament = counts.ornament * unit;
		const end = counts.end * unit;
		const rail = Math.max(0, (length - start - ornament - end) / 2);
		const tiles = (from: number, piece: GiltFramePiece) => {
			if (rail <= 0) return;
			const count = Math.max(1, Math.round(rail / (tile * unit)));
			const step = rail / count;
			for (let i = 0; i < count; i++) at(piece, from + i * step, from + (i + 1) * step);
		};
		tiles(start, pieces.railA);
		at(pieces.ornament, start + rail, start + rail + ornament);
		tiles(start + rail + ornament, pieces.railB);
	};

	const top = UNITS.railTop * unit;
	const bottom = UNITS.railBottom * unit;
	const side = UNITS.railSide * unit;

	edge(
		width,
		UNITS.top,
		UNITS.tileAcross,
		{ ornament: 'e-t', railA: 'r-t-a', railB: 'r-t-b' },
		(piece, from, to) => place(piece, from, 0, to, top)
	);
	edge(
		width,
		UNITS.bottom,
		UNITS.tileAcross,
		{ ornament: 'e-b', railA: 'r-b-a', railB: 'r-b-b' },
		(piece, from, to) => place(piece, from, height - bottom, to, height)
	);
	edge(
		height,
		UNITS.side,
		UNITS.tileDown,
		{ ornament: 'e-l', railA: 'r-l-a', railB: 'r-l-b' },
		(piece, from, to) => place(piece, 0, from, side, to)
	);
	edge(
		height,
		UNITS.side,
		UNITS.tileDown,
		{ ornament: 'e-r', railA: 'r-r-a', railB: 'r-r-b' },
		(piece, from, to) => place(piece, width - side, from, width, to)
	);

	// The corners last: they sit over the edges' spacers.
	const cornerHeight = UNITS.cornerHeight * unit;
	const { corners } = UNITS;
	place('c-tl', 0, 0, corners['c-tl'] * unit, cornerHeight);
	place('c-tr', width - corners['c-tr'] * unit, 0, width, cornerHeight);
	place('c-bl', 0, height - cornerHeight, corners['c-bl'] * unit, height);
	place('c-br', width - corners['c-br'] * unit, height - cornerHeight, width, height);
	return placements;
}

let piecesPromise: Promise<GiltFramePieceImages> | null = null;

/** Decode the sixteen pieces once per window; a failed load is retried next time. */
export function loadGiltFramePieces(): Promise<GiltFramePieceImages> {
	if (!piecesPromise) {
		const entries = Object.entries(GILT_FRAME_PIECE_SRC) as [GiltFramePiece, string][];
		piecesPromise = Promise.all(
			entries.map(async ([piece, src]) => [piece, await loadImageElement(src)] as const)
		).then(
			(loaded) => Object.fromEntries(loaded) as GiltFramePieceImages,
			(error: unknown) => {
				piecesPromise = null;
				throw error;
			}
		);
	}
	return piecesPromise;
}

/**
 * Paint the frame over the whole `width` x `height` of `ctx` (CSS pixels, the
 * context already scaled by the device ratio), with the drop shadow the CSS
 * frame casts onto the picture inside it.
 */
export function paintGiltFrame(
	ctx: CanvasRenderingContext2D,
	pieces: GiltFramePieceImages,
	width: number,
	height: number,
	thickness: number
): void {
	const pixelRatio = ctx.getTransform().a || 1;
	// Drawn on its own layer first so the shadow falls from the frame as one
	// shape, not from each piece onto its neighbour.
	const layer = document.createElement('canvas');
	layer.width = Math.round(width * pixelRatio);
	layer.height = Math.round(height * pixelRatio);
	const layerCtx = layer.getContext('2d');
	if (!layerCtx) throw new Error('Could not paint the gilt frame: no 2D canvas context');
	layerCtx.scale(pixelRatio, pixelRatio);
	layerCtx.imageSmoothingEnabled = true;
	layerCtx.imageSmoothingQuality = 'high';
	for (const { piece, x, y, w, h } of giltFrameLayout(width, height, thickness, pixelRatio)) {
		layerCtx.drawImage(pieces[piece], x, y, w, h);
	}

	ctx.save();
	// Shadow sizes are in device pixels: the transform does not scale them.
	ctx.shadowColor = 'rgba(0, 0, 0, 0.45)';
	ctx.shadowBlur = 10 * pixelRatio;
	ctx.shadowOffsetY = 4 * pixelRatio;
	ctx.drawImage(layer, 0, 0, width, height);
	ctx.restore();
}
