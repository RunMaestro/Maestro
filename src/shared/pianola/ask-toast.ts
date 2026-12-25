/** Titles of the toasts that announce an ask. The window that settles the ask withdraws them. */
export const ASK_TOAST_TITLE = {
	waiting: 'Waiting for your answer',
	handoff_failed: 'Pianola could not answer. This needs you',
	handoff_timeout: 'Pianola did not decide in time. This needs you',
} as const;

const TITLES = new Set<string>(Object.values(ASK_TOAST_TITLE));

export const isAskToastTitle = (title: string): boolean => TITLES.has(title);
