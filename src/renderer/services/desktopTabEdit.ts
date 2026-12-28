import type { AITab } from '../types';
import type { AITabData } from '../../main/web-server/types';
import { notifyToast } from '../stores/notificationStore';
import { selectSessionById, updateAiTab, useSessionStore } from '../stores/sessionStore';
import { logger } from '../utils/logger';
import { notifyStarredSessionsChanged } from '../utils/starredSessions';

type EditableField = 'name' | 'starred' | 'hasUnread';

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

interface PendingEdit {
	/** The value asked for last. */
	value: unknown;
	/** The last value the desktop is known to have. */
	confirmed: unknown;
	/** Requests still waiting for an answer. */
	count: number;
	/** Ends the hold on an unread mark the desktop has already taken. */
	holdTimer?: ReturnType<typeof setTimeout>;
}

/**
 * Edits still waiting for the desktop, by agent, tab and field. When several
 * edits overlap, a failed one falls back to `confirmed`, never to a value that
 * also failed.
 */
const pendingEdits = new Map<string, PendingEdit>();

/**
 * How long an unread mark is held after the desktop took it, if no frame shows
 * it. The desktop looks for changes every 500 ms, so a frame is due well within.
 */
export const UNREAD_HOLD_MS = 2000;

const editKey = (sessionId: string, tabId: string, field: EditableField) =>
	`${sessionId}:${tabId}:${field}`;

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

	const key = editKey(sessionId, tabId, field);
	const pending: PendingEdit = pendingEdits.get(key) ?? { value, confirmed: tab[field], count: 0 };
	clearTimeout(pending.holdTimer);
	pending.value = value;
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
		if (pending.count === 0) {
			if (field === 'hasUnread' && pending.value && pending.confirmed) {
				pending.holdTimer = setTimeout(() => endUnreadHold(sessionId, tabId), UNREAD_HOLD_MS);
			} else {
				pendingEdits.delete(key);
			}
		}
	}
}

/** Stop holding a mark, and drop it if the last frame said the tab is read. */
function endUnreadHold(sessionId: string, tabId: string): void {
	const key = editKey(sessionId, tabId, 'hasUnread');
	const pending = pendingEdits.get(key);
	pendingEdits.delete(key);
	if (pending && !pending.confirmed && findTab(sessionId, tabId)?.hasUnread) {
		updateAiTab(sessionId, tabId, (current) => ({ ...current, hasUnread: false }));
	}
}

/**
 * Take note of a `tabs_changed` frame, and return the tabs whose unread dot it
 * must not change because an unread mark made here is on its way.
 *
 * The desktop can answer the request before it sends the frame that shows the
 * mark, and an older frame can arrive in between. So the hold outlives the
 * request until a frame shows the mark, or for {@link UNREAD_HOLD_MS}. What the
 * held frames said is kept in `confirmed` and applied when the hold ends, so a
 * hold can delay the desktop but never overrule it.
 */
export function holdUnreadMarks(sessionId: string, frame: readonly AITabData[]): Set<string> {
	const held = new Set<string>();
	for (const tab of frame) {
		const key = editKey(sessionId, tab.id, 'hasUnread');
		const pending = pendingEdits.get(key);
		if (!pending) continue;
		pending.confirmed = Boolean(tab.hasUnread);
		if (!pending.value) continue;
		held.add(tab.id);
		if (pending.count === 0 && pending.confirmed) {
			clearTimeout(pending.holdTimer);
			pendingEdits.delete(key);
		}
	}
	return held;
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

/**
 * Mark an AI tab read or unread from the browser, for a choice the user made. A
 * dot that goes away because the user looked at the tab stays local to this
 * client. See {@link renameTabThroughDesktop} and {@link holdUnreadMarks}.
 */
export function markTabUnreadThroughDesktop(
	sessionId: string,
	tabId: string,
	unread: boolean
): Promise<boolean> {
	return editTabThroughDesktop({
		sessionId,
		tabId,
		field: 'hasUnread',
		value: unread,
		request: () => window.maestro.web.requestMarkTabUnread(sessionId, tabId, unread),
		failureTitle: unread ? 'Could not mark tab as unread' : 'Could not mark tab as read',
	});
}
