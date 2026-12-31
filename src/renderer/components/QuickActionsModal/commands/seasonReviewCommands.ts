import type { QuickAction } from '../types';

interface BuildSeasonReviewCommandsArgs {
	/** `canOpenSeasonReview()`: December 1 to January 15, with the Usage Dashboard on. */
	available: boolean;
	openSeasonReview: () => void;
	setQuickActionOpen: (open: boolean) => void;
	shortcut?: QuickAction['shortcut'];
}

/** Palette entry for the year's film, while its season lasts. */
export function buildSeasonReviewCommands({
	available,
	openSeasonReview,
	setQuickActionOpen,
	shortcut,
}: BuildSeasonReviewCommandsArgs): QuickAction[] {
	if (!available) return [];
	return [
		{
			id: 'seasonReview',
			label: 'Season in Review',
			shortcut,
			subtext: 'Watch a short film of your year with your agents',
			action: () => {
				setQuickActionOpen(false);
				openSeasonReview();
			},
		},
	];
}
