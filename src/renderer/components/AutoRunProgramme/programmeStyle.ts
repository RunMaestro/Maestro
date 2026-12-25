/**
 * The printed programme's paper, ink and type. It is a piece of theatre
 * stationery, so its colours are the house's rather than the active theme's.
 * It comes in two card stocks: cream (the playbill on runmaestro.ai,
 * `.v3-playbill` / `.v3-leaf*` in the site's v3.css) on a light theme, and
 * midnight velvet on a dark one. `programmeStock()` picks; the modal and the
 * saved image both print on the stock it returns.
 *
 * Every text colour here clears WCAG AAA (7:1) on every paper tone it is
 * printed on; `programmeStyle.test.ts` holds it there with `isReadableOn()`.
 * AA was not enough: thin type at reading size still looked washed out at 6:1.
 */
import type { AutoRunProgramme, AutoRunProgrammeOutcome } from '../../../shared/autoRunProgramme';
import { MONO_FALLBACK_STACK } from '../../../shared/fontStack';
import { relativeLuminance } from '../../../shared/colorContrast';
import { formatCalendarDay } from '../../../shared/formatters';
import { toLocalYmd } from '../../../shared/localDay';
import type { Theme } from '../../types';
import { THEATRE_COLORS } from '../../utils/theatrePalette';
import stageArt from '../../assets/programme/stage.webp';

/** The stage painting printed across the top of the programme. */
export const PROGRAMME_STAGE_ART = stageArt;
/** Pixel size of `PROGRAMME_STAGE_ART`, for laying it out before it decodes. */
export const PROGRAMME_STAGE_ART_SIZE = { width: 1280, height: 420 } as const;

/** The bundled webfont that leads `PROGRAMME_SERIF`; a canvas must load it by name first. */
export const PROGRAMME_WEBFONT = 'Gelasio';
/**
 * Book serif for the title, act names and notes. A sturdy screen face on every
 * platform: Baskerville's hairline strokes fade out at reading size.
 */
export const PROGRAMME_SERIF = `${PROGRAMME_WEBFONT}, Georgia, "Times New Roman", serif`;
/** The small print: kickers, numerals, captions, the colophon. */
export const PROGRAMME_MONO = MONO_FALLBACK_STACK;
/** Weight of the act names, notes and footer values: a step over regular, so the strokes hold. */
export const PROGRAMME_TEXT_WEIGHT = 500;
/** Weight of the title and the small print. */
export const PROGRAMME_STRONG_WEIGHT = 600;

/** One card stock: the paper and everything printed on it. */
export interface ProgrammeStock {
	/** Card stock, and the deeper tone it takes toward the edge. */
	paper: string;
	paperDeep: string;
	/** The light falling on the top of the sheet, and the same colour faded out. */
	sheen: string;
	sheenEnd: string;
	ink: string;
	/** Kickers, captions, numerals: a shade under the ink, not a pale tint of it. */
	inkSoft: string;
	/** Hairlines and the dotted leaders (never text). */
	rule: string;
	/** Rust: the act labels in the notes, a tally with tasks left, the undone line. */
	rust: string;
	/** The gilt border round the sheet (never text). */
	gilt: string;
}

export const PROGRAMME_STOCKS = {
	cream: {
		paper: '#fbf5e6',
		paperDeep: '#f1e6cb',
		sheen: 'rgba(255, 255, 255, 0.35)',
		sheenEnd: 'rgba(255, 255, 255, 0)',
		ink: THEATRE_COLORS.ticketInk,
		inkSoft: '#3a2352',
		rule: 'rgba(42, 20, 64, 0.4)',
		rust: '#6e2c10',
		gilt: '#b8862e',
	},
	midnight: {
		paper: '#1c112b',
		paperDeep: '#130a1f',
		sheen: 'rgba(122, 79, 184, 0.22)',
		sheenEnd: 'rgba(122, 79, 184, 0)',
		ink: THEATRE_COLORS.parchment,
		inkSoft: '#d8c6a0',
		rule: 'rgba(243, 228, 194, 0.32)',
		rust: '#f2ab7c',
		gilt: THEATRE_COLORS.gold,
	},
} as const satisfies Record<string, ProgrammeStock>;

/**
 * The stock to print on: cream on a light theme, midnight on a dark one. Read
 * from the background, not `theme.mode`: a custom theme's mode is fixed
 * whatever colours the user gives it, and a vibe theme can be either.
 */
export function programmeStock(theme: Pick<Theme, 'colors'>): ProgrammeStock {
	const luminance = relativeLuminance(theme.colors.bgMain);
	return luminance !== null && luminance > 0.4 ? PROGRAMME_STOCKS.cream : PROGRAMME_STOCKS.midnight;
}

/** Text on the status banner, on either stock: the fills below do not change. */
export const PROGRAMME_BANNER_INK = '#fbf3e0';

/** The status banner's fill for each way a run ends: green, amber, red. */
export const PROGRAMME_BANNER_FILLS: Readonly<Record<AutoRunProgrammeOutcome, string>> = {
	complete: '#1f5a32',
	incomplete: '#8a5200',
	failed: '#8e1f1f',
};

/** Letter spacing of the small print, in em: tracked, but not so wide the words fall apart. */
export const PROGRAMME_SMALL_CAPS_TRACKING = 0.1;

/** The kicker above the title. */
export const PROGRAMME_KICKER = 'Maestro Hall presents';
/** The heading over the paragraph about what the run did. */
export const PROGRAMME_NOTES_HEADING = 'Programme Notes';

/** The line under the title: `An Auto Run in three acts · Dec 14, 2026`. */
export function programmeSubLine(
	programme: Pick<AutoRunProgramme, 'subtitle' | 'finishedAt'>
): string {
	return `${programme.subtitle} · ${formatCalendarDay(toLocalYmd(programme.finishedAt))}`;
}

/** The small print at the foot of the sheet. */
export const PROGRAMME_COLOPHON = 'No flash photography, and please silence your agents';

/** One column of the footer; `detail` is a small line under the value. */
export interface ProgrammeFooterColumn {
	label: string;
	value: string;
	detail?: string;
}

/**
 * The footer's columns: Conductor (the agent's name, its provider under it),
 * Running time, and Box office when the cost is known.
 */
export function programmeFooter(
	programme: Pick<AutoRunProgramme, 'conductor' | 'provider' | 'runningTime' | 'boxOffice'>
): ProgrammeFooterColumn[] {
	const columns: ProgrammeFooterColumn[] = [
		{
			label: 'Conductor',
			value: programme.conductor,
			...(programme.provider !== programme.conductor ? { detail: programme.provider } : {}),
		},
		{ label: 'Running time', value: programme.runningTime },
	];
	if (programme.boxOffice) columns.push({ label: 'Box office', value: programme.boxOffice });
	return columns;
}
