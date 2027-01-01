/**
 * Whether Season in Review is offered right now. The hotkey, the command
 * palette, the hamburger menu, the shortcut lists and the modal host all ask
 * this one function, so out of season (or with the Usage Dashboard off, which
 * is where its numbers come from) it leaves no trace in any of them.
 */
import { isSeasonReviewOpen } from '../../shared/seasonReview';

export function canOpenSeasonReview(
	encoreFeatures: { usageStats?: boolean } | null | undefined,
	now?: number
): boolean {
	return encoreFeatures?.usageStats === true && isSeasonReviewOpen(now);
}
