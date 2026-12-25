/**
 * Sending the open thread's failed message again, for a surface outside the main panel: the error
 * details offer the same recovery as the bar they open from. Registered by MainPanel, which owns
 * the bar and the replay.
 */
let retry: (() => void) | null = null;

export function registerFailedMessageRetry(fn: (() => void) | null): void {
	retry = fn;
}

export function retryFailedMessageNow(): void {
	retry?.();
}
