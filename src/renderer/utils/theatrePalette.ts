/**
 * The fixed colours of the theatre dressing (the runmaestro.ai house: velvet,
 * gilt, the cream ticket). Stage pieces keep these in every theme; text that
 * sits on a themed surface goes through `theatreGoldOn()` so it stays legible
 * on a light or high-contrast theme too.
 */
import { readableTextOn } from '../../shared/colorContrast';

export const THEATRE_COLORS = {
	/** Gilt, the site's `--v2-gold` and `--v2-gold-bright`. */
	gold: '#d4a017',
	goldBright: '#f4c430',
	/** Velvet: the site nav's bar gradient, and the GitHub button. */
	velvetTop: '#5b2d91',
	velvetBottom: '#42206e',
	velvet: '#4b2380',
	velvetEdge: '#7a4fb8',
	/** Text on velvet. */
	parchment: '#f3e4c2',
	/** The ticket's card stock and ink. */
	ticket: '#f3e4c2',
	ticketInk: '#2a1440',
	ticketInkSoft: '#6b3fa0',
	ticketCost: '#8a2f12',
	/** The Leaderboard button's gold, and the dark ink on it. */
	goldButtonTop: '#f0c057',
	goldButtonBottom: '#dca23a',
	goldButtonInk: '#23103a',
	/** Lit and unlit marquee bulbs. */
	bulbLit: '#ffd75e',
	bulbUnlit: '#4a3a1c',
} as const;

/** The bright gilt, darkened just enough to read on `background` (a themed surface). */
export function theatreGoldOn(background: string): string {
	return readableTextOn(THEATRE_COLORS.goldBright, [background]);
}
