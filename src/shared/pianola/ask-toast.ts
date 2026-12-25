/** Titles of the toasts that announce an ask. The window that settles the ask withdraws them. */
export const ASK_TOAST_TITLE = {
	waiting: 'Waiting for your answer',
	handoff_failed: 'Pianola could not answer. This needs you',
	handoff_timeout: 'Pianola did not decide in time. This needs you',
} as const;

const TITLES = new Set<string>(Object.values(ASK_TOAST_TITLE));

export const isAskToastTitle = (title: string): boolean => TITLES.has(title);

/**
 * How a hand-over to the judging agent begins. Its turn is Pianola's own work: what
 * matters to the user is the question or the answer, so its end raises no toast.
 */
export const JUDGE_HANDOFF_OPENING =
	'A watched agent is waiting on a decision and no rule covers it.';
