/**
 * The printed programme's paper, ink and type. Fixed in every theme: it is a
 * piece of theatre stationery, so it takes the playbill's colours from
 * runmaestro.ai (`.v3-playbill` / `.v3-leaf*` in the site's v3.css) rather
 * than the active theme's. The modal and the saved image both read this file.
 */
import type { AutoRunProgramme } from '../../../shared/autoRunProgramme';
import { MONO_FALLBACK_STACK } from '../../../shared/fontStack';
import { formatCalendarDay } from '../../../shared/formatters';
import { toLocalYmd } from '../../../shared/localDay';
import { THEATRE_COLORS } from '../../utils/theatrePalette';
import stageArt from '../../assets/programme/stage.webp';

/** The stage painting printed across the top of the programme. */
export const PROGRAMME_STAGE_ART = stageArt;
/** Pixel size of `PROGRAMME_STAGE_ART`, for laying it out before it decodes. */
export const PROGRAMME_STAGE_ART_SIZE = { width: 1280, height: 420 } as const;

/** Book serif for the title, act names and notes: Baskerville on macOS, the bundled Gelasio elsewhere. */
export const PROGRAMME_SERIF =
	'Baskerville, "Baskerville Old Face", "Big Caslon", Gelasio, Georgia, "Times New Roman", serif';
/** The small print: kickers, numerals, captions, the colophon. */
export const PROGRAMME_MONO = MONO_FALLBACK_STACK;

export const PROGRAMME_COLORS = {
	/** Card stock, and the deeper tone it takes toward the edge. */
	paper: '#f3e6c8',
	paperDeep: '#e4d2a9',
	ink: THEATRE_COLORS.ticketInk,
	/** Kickers, captions, numerals: the ink at 72%. */
	inkSoft: 'rgba(42, 20, 64, 0.72)',
	/** Hairlines and the dotted leaders. */
	rule: 'rgba(42, 20, 64, 0.28)',
	/** Rust: the act labels in the notes, a tally with tasks left, the undone line. */
	rust: '#7a3b1e',
	/** The gilt border round the sheet. */
	gilt: '#b8862e',
} as const;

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

/** The footer's columns: Conductor, Running time, and Box office when the cost is known. */
export function programmeFooter(
	programme: Pick<AutoRunProgramme, 'conductor' | 'runningTime' | 'boxOffice'>
): Array<[string, string]> {
	const columns: Array<[string, string]> = [
		['Conductor', programme.conductor],
		['Running time', programme.runningTime],
	];
	if (programme.boxOffice) columns.push(['Box office', programme.boxOffice]);
	return columns;
}
