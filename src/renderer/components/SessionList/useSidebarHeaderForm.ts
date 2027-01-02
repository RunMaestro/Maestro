/**
 * What the Left Bar header gives up, and in which order, as it runs out of room.
 *
 * The row neither wraps nor scrolls. The brand is the last label to go: the
 * now-playing filename drops first (the pill's tooltip names the file), then
 * the LIVE / OFFLINE text (its icon and color still tell the state; only Studio
 * has it), then the wordmark. A label is drawn whole or not at all. When the
 * icons alone do not fit, the trophy goes: the hamburger menu still opens About.
 *
 * Each form is measured by `useFittingStep`, not predicted from pixel
 * constants. The constants reserved room for the widest label in every state,
 * so the wordmark vanished from a header that still had space for it.
 */

import type { RefObject } from 'react';
import { useFittingStep } from '../../hooks/ui/useOptionalLabelFits';

export interface SidebarHeaderForm {
	wordmark: boolean;
	liveLabel: boolean;
	nowPlayingLabel: boolean;
	trophy: boolean;
}

/** Widest first. The LIVE text returns once the wider wordmark has made room for it. */
const HEADER_FORMS: readonly SidebarHeaderForm[] = [
	{ wordmark: true, liveLabel: true, nowPlayingLabel: true, trophy: true },
	{ wordmark: true, liveLabel: true, nowPlayingLabel: false, trophy: true },
	{ wordmark: true, liveLabel: false, nowPlayingLabel: false, trophy: true },
	{ wordmark: false, liveLabel: true, nowPlayingLabel: false, trophy: true },
	{ wordmark: false, liveLabel: false, nowPlayingLabel: false, trophy: true },
	{ wordmark: false, liveLabel: false, nowPlayingLabel: false, trophy: false },
];

/**
 * @param rowRef The element holding the brand and the indicators. Keep the
 *   hamburger outside it: its open dropdown would count as overflow.
 * @param contentKey Changes when anything in the row changes width.
 */
export function useSidebarHeaderForm(
	rowRef: RefObject<HTMLElement | null>,
	contentKey: string
): SidebarHeaderForm {
	return HEADER_FORMS[useFittingStep(rowRef, { steps: HEADER_FORMS.length - 1, contentKey })];
}
