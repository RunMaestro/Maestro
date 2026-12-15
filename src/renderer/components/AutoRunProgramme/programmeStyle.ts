/**
 * The printed programme's paper, ink and type. Fixed in every theme: it is a
 * piece of theatre stationery, like the About window's ticket, so it takes the
 * house colours (`THEATRE_COLORS`) rather than the active theme's.
 */
import { THEATRE_COLORS, theatreGoldOn } from '../../utils/theatrePalette';
import stageArt from '../../assets/programme/stage.webp';

/** The stage painting printed across the top of the programme. */
export const PROGRAMME_STAGE_ART = stageArt;
/** Pixel size of `PROGRAMME_STAGE_ART`, for laying it out before it decodes. */
export const PROGRAMME_STAGE_ART_SIZE = { width: 1280, height: 420 } as const;

/** Book serif: Baskerville on macOS, the bundled Gelasio elsewhere. */
export const PROGRAMME_SERIF =
	'Baskerville, "Baskerville Old Face", "Big Caslon", Gelasio, Georgia, "Times New Roman", serif';

const PAPER = '#f7ecd2';

export const PROGRAMME_COLORS = {
	paper: PAPER,
	/** The double rule round the sheet, and the hairlines between acts. */
	rule: THEATRE_COLORS.gold,
	ink: THEATRE_COLORS.ticketInk,
	title: THEATRE_COLORS.velvet,
	/** Captions (Conductor, Running time) and the italic act times. */
	caption: THEATRE_COLORS.ticketInkSoft,
	/** Act numerals: the gilt, darkened until it reads on paper. */
	numeral: theatreGoldOn(PAPER),
	/** The line about what was left undone. */
	undone: THEATRE_COLORS.ticketCost,
	primaryButton: THEATRE_COLORS.velvet,
	primaryButtonInk: THEATRE_COLORS.parchment,
	secondaryButton: THEATRE_COLORS.goldButtonTop,
	secondaryButtonInk: THEATRE_COLORS.goldButtonInk,
} as const;

/** The kicker above the title. */
export const PROGRAMME_KICKER = 'Tonight at Maestro Hall';
