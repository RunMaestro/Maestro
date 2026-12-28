export const HIDDEN_PROGRESS_LOG_PREFIX = 'hidden-progress:';

export function buildHiddenProgressLogId(tabId: string): string {
	return `${HIDDEN_PROGRESS_LOG_PREFIX}${tabId}`;
}
