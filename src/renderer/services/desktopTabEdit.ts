import type { AITab } from '../types';
import { notifyToast } from '../stores/notificationStore';
import { selectSessionById, updateAiTab, useSessionStore } from '../stores/sessionStore';
import { logger } from '../utils/logger';
import { notifyStarredSessionsChanged } from '../utils/starredSessions';

type EditableField = 'name' | 'starred';

interface DesktopEditResult {
	success: boolean;
	error?: string;
}

interface TabEdit<K extends EditableField> {
	sessionId: string;
	tabId: string;
	field: K;
	value: AITab[K];
	request: () => Promise<DesktopEditResult>;
	/** Toast title when the edit fails. Omit for an edit the user did not make. */
	failureTitle?: string;
}

/**
 * Edits still waiting for the desktop, by agent, tab and field. `confirmed` is
 * the last value the desktop is known to have, so when several edits overlap a
 * failed one never falls back to a value that also failed.
 */
const pendingEdits = new Map<string, { confirmed: unknown; count: number }>();

function findTab(sessionId: string, tabId: string): AITab | undefined {
	return selectSessionById(sessionId)(useSessionStore.getState())?.aiTabs.find(
		(tab) => tab.id === tabId
	);
}

/** Show the edit at once, ask the desktop to make it, and undo it if it does not. */
async function editTabThroughDesktop<K extends EditableField>({
	sessionId,
	tabId,
	field,
	value,
	request,
	failureTitle,
}: TabEdit<K>): Promise<boolean> {
	const tab = findTab(sessionId, tabId);
	if (!tab) return false;

	const key = `${sessionId}:${tabId}:${field}`;
	const pending = pendingEdits.get(key) ?? { confirmed: tab[field], count: 0 };
	pending.count += 1;
	pendingEdits.set(key, pending);

	const show = (next: AITab[K]) =>
		updateAiTab(sessionId, tabId, (current) => ({
			...current,
			[field]: next,
			...(field === 'name' ? { isGeneratingName: false } : {}),
		}));
	show(value);

	try {
		const result = await request();
		if (!result.success) throw new Error(result.error || 'The desktop refused the change.');
		pending.confirmed = value;
		return true;
	} catch (error) {
		logger.error(`[desktopTabEdit] Failed to change tab ${field}:`, undefined, error);
		// A newer edit, or a change made on the desktop, has replaced this one.
		if (findTab(sessionId, tabId)?.[field] !== value) return false;
		show(pending.confirmed as AITab[K]);
		if (failureTitle) {
			notifyToast({
				color: 'red',
				title: failureTitle,
				message: error instanceof Error ? error.message : String(error),
			});
		}
		return false;
	} finally {
		pending.count -= 1;
		if (pending.count === 0) pendingEdits.delete(key);
	}
}

/**
 * Rename an AI tab from the browser. The desktop owns the tab inventory, and a
 * save from a browser never changes the stored tabs, so a name that is only
 * written here is lost on reload. The desktop also writes the provider and
 * history records, so callers must not write them as well.
 *
 * @param options.automatic The user did not type this name: a failure restores
 *   the old one without a toast.
 */
export function renameTabThroughDesktop(
	sessionId: string,
	tabId: string,
	name: string | null,
	options?: { automatic?: boolean }
): Promise<boolean> {
	return editTabThroughDesktop({
		sessionId,
		tabId,
		field: 'name',
		value: name || null,
		request: () => window.maestro.web.requestRenameTab(sessionId, tabId, name || ''),
		failureTitle: options?.automatic ? undefined : 'Could not rename tab',
	});
}

/** Star or unstar an AI tab from the browser. See {@link renameTabThroughDesktop}. */
export async function starTabThroughDesktop(
	sessionId: string,
	tabId: string,
	starred: boolean
): Promise<boolean> {
	const saved = await editTabThroughDesktop({
		sessionId,
		tabId,
		field: 'starred',
		value: starred,
		request: () => window.maestro.web.requestStarTab(sessionId, tabId, starred),
		failureTitle: starred ? 'Could not star tab' : 'Could not unstar tab',
	});
	// The desktop refreshed its own starred list; this client keeps a separate one.
	if (saved) notifyStarredSessionsChanged();
	return saved;
}
