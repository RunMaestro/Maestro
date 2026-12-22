/**
 * The printed programme's paper, ink and type. Fixed in every theme: it is a
 * piece of theatre stationery, so it takes the playbill's colours from
 * runmaestro.ai (`.v3-playbill` / `.v3-leaf*` in the site's v3.css) rather
 * than the active theme's. The modal and the saved image both read this file.
 *
 * Every text colour here clears WCAG AA (4.5:1) on every paper tone it is
 * printed on; `programmeStyle.test.ts` holds it there with `isReadableOn()`.
 */
import type { AutoRunProgramme, AutoRunProgrammeOutcome } from '../../../shared/autoRunProgramme';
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
	/** Kickers, captions, numerals: a lighter ink that still reads on both paper tones. */
	inkSoft: '#553d6b',
	/** Hairlines and the dotted leaders (never text). */
	rule: 'rgba(42, 20, 64, 0.28)',
	/** Rust: the act labels in the notes, a tally with tasks left, the undone line. */
	rust: '#7a3b1e',
	/** The gilt border round the sheet (never text). */
	gilt: '#b8862e',
	/** Text on the status banner. */
	bannerInk: '#fbf3e0',
} as const;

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
