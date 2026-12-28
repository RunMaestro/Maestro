import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
	holdUnreadMarks,
	markTabUnreadThroughDesktop,
	renameTabThroughDesktop,
	starTabThroughDesktop,
	UNREAD_HOLD_MS,
} from '../../../renderer/services/desktopTabEdit';
import { useNotificationStore } from '../../../renderer/stores/notificationStore';
import { updateAiTab, useSessionStore } from '../../../renderer/stores/sessionStore';
import { onStarredSessionsChanged } from '../../../renderer/utils/starredSessions';
import type { AITabData } from '../../../main/web-server/types';
import { createMockAITab, createMockSession } from '../../helpers';

type Result = { success: boolean; error?: string };

const requestRenameTab = vi.fn<(...args: unknown[]) => Promise<Result>>();
const requestStarTab = vi.fn<(...args: unknown[]) => Promise<Result>>();
const requestMarkTabUnread = vi.fn<(...args: unknown[]) => Promise<Result>>();

const tab = () => useSessionStore.getState().sessions[0].aiTabs[0];
const toasts = () => useNotificationStore.getState().toasts;

/** A desktop reply the test settles by hand. */
function deferred() {
	let resolve!: (result: Result) => void;
	const promise = new Promise<Result>((r) => (resolve = r));
	return { promise, resolve };
}

beforeEach(() => {
	requestRenameTab.mockReset().mockResolvedValue({ success: true });
	requestStarTab.mockReset().mockResolvedValue({ success: true });
	requestMarkTabUnread.mockReset().mockResolvedValue({ success: true });
	window.maestro = {
		...window.maestro,
		web: { ...window.maestro.web, requestRenameTab, requestStarTab, requestMarkTabUnread },
	} as typeof window.maestro;
	useNotificationStore.setState({ toasts: [] });
	useSessionStore.setState({
		sessions: [
			createMockSession({
				id: 'session-1',
				aiTabs: [createMockAITab({ id: 'tab-1', name: 'Old', isGeneratingName: true })],
				activeTabId: 'tab-1',
			}),
		],
		activeSessionId: 'session-1',
	});
});

describe('renameTabThroughDesktop', () => {
	it('shows the name before the desktop answers and keeps it when it agrees', async () => {
		const reply = deferred();
		requestRenameTab.mockReturnValue(reply.promise);

		const renamed = renameTabThroughDesktop('session-1', 'tab-1', 'New');
		expect(tab()).toMatchObject({ name: 'New', isGeneratingName: false });
		expect(requestRenameTab).toHaveBeenCalledWith('session-1', 'tab-1', 'New');

		reply.resolve({ success: true });
		expect(await renamed).toBe(true);
		expect(tab().name).toBe('New');
		expect(toasts()).toHaveLength(0);
	});

	it('sends an empty name to clear the name', async () => {
		await renameTabThroughDesktop('session-1', 'tab-1', null);

		expect(requestRenameTab).toHaveBeenCalledWith('session-1', 'tab-1', '');
		expect(tab().name).toBeNull();
	});

	it('puts the old name back and says why when the desktop refuses', async () => {
		requestRenameTab.mockResolvedValue({ success: false, error: 'Tab not found: tab-1' });

		expect(await renameTabThroughDesktop('session-1', 'tab-1', 'New')).toBe(false);

		expect(tab().name).toBe('Old');
		expect(toasts()).toMatchObject([
			{ title: 'Could not rename tab', message: 'Tab not found: tab-1' },
		]);
	});

	it('puts the old name back when the desktop cannot be reached', async () => {
		requestRenameTab.mockRejectedValue(new Error('socket closed'));

		expect(await renameTabThroughDesktop('session-1', 'tab-1', 'New')).toBe(false);

		expect(tab().name).toBe('Old');
		expect(toasts()).toHaveLength(1);
	});

	it('restores an automatic name without a toast', async () => {
		requestRenameTab.mockResolvedValue({ success: false });

		await renameTabThroughDesktop('session-1', 'tab-1', 'Generated', { automatic: true });

		expect(tab().name).toBe('Old');
		expect(toasts()).toHaveLength(0);
	});

	it('falls back to the last name the desktop took when overlapping renames fail', async () => {
		const first = deferred();
		const second = deferred();
		requestRenameTab.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);

		const renames = [
			renameTabThroughDesktop('session-1', 'tab-1', 'First'),
			renameTabThroughDesktop('session-1', 'tab-1', 'Second'),
		];
		first.resolve({ success: false });
		await renames[0];
		expect(tab().name).toBe('Second');

		second.resolve({ success: false });
		await renames[1];
		expect(tab().name).toBe('Old');
	});

	it('leaves a name the desktop set meanwhile alone', async () => {
		const reply = deferred();
		requestRenameTab.mockReturnValue(reply.promise);

		const renamed = renameTabThroughDesktop('session-1', 'tab-1', 'New');
		updateAiTab('session-1', 'tab-1', (t) => ({ ...t, name: 'From desktop' }));
		reply.resolve({ success: false });
		await renamed;

		expect(tab().name).toBe('From desktop');
	});
});

describe('starTabThroughDesktop', () => {
	it('stars the tab and refreshes the starred list', async () => {
		const onChanged = vi.fn();
		const unsubscribe = onStarredSessionsChanged(onChanged);

		expect(await starTabThroughDesktop('session-1', 'tab-1', true)).toBe(true);
		unsubscribe();

		expect(requestStarTab).toHaveBeenCalledWith('session-1', 'tab-1', true);
		expect(tab().starred).toBe(true);
		expect(onChanged).toHaveBeenCalledTimes(1);
	});

	it('takes the star back and says why when the desktop refuses', async () => {
		requestStarTab.mockResolvedValue({ success: false, error: 'nothing to star' });

		expect(await starTabThroughDesktop('session-1', 'tab-1', true)).toBe(false);

		expect(tab().starred).toBe(false);
		expect(toasts()).toMatchObject([{ title: 'Could not star tab', message: 'nothing to star' }]);
	});
});

describe('markTabUnreadThroughDesktop', () => {
	/** Whether a frame in which the desktop says `hasUnread` must leave the dot alone. */
	const isHeld = (hasUnread: boolean) =>
		holdUnreadMarks('session-1', [{ id: 'tab-1', hasUnread } as AITabData]).has('tab-1');

	beforeEach(() => {
		vi.useFakeTimers();
	});

	afterEach(() => {
		// Ends any hold, so none reaches the next test.
		vi.runOnlyPendingTimers();
		vi.useRealTimers();
	});

	it.each([true, false])(
		'sends the choice of the user to the desktop: unread %s',
		async (unread) => {
			updateAiTab('session-1', 'tab-1', (t) => ({ ...t, hasUnread: !unread }));

			expect(await markTabUnreadThroughDesktop('session-1', 'tab-1', unread)).toBe(true);

			expect(requestMarkTabUnread).toHaveBeenCalledWith('session-1', 'tab-1', unread);
			expect(tab().hasUnread).toBe(unread);
			expect(toasts()).toHaveLength(0);
		}
	);

	it('holds the mark until a frame shows it, past the answer of the desktop', async () => {
		const reply = deferred();
		requestMarkTabUnread.mockReturnValue(reply.promise);
		const marked = markTabUnreadThroughDesktop('session-1', 'tab-1', true);
		expect(isHeld(false)).toBe(true);

		reply.resolve({ success: true });
		await marked;
		expect(isHeld(false)).toBe(true);
		expect(isHeld(true)).toBe(true);

		// The desktop has shown the mark, so from here on it can clear it.
		expect(isHeld(false)).toBe(false);
	});

	it('ends the hold when no frame shows the mark', async () => {
		await markTabUnreadThroughDesktop('session-1', 'tab-1', true);
		vi.advanceTimersByTime(UNREAD_HOLD_MS);

		expect(tab().hasUnread).toBe(true);
		expect(isHeld(false)).toBe(false);
	});

	it('clears the mark at the end of the hold when the last frame said read', async () => {
		await markTabUnreadThroughDesktop('session-1', 'tab-1', true);
		isHeld(false);
		expect(tab().hasUnread).toBe(true);

		vi.advanceTimersByTime(UNREAD_HOLD_MS);

		expect(tab().hasUnread).toBe(false);
	});

	it('releases the hold and takes the mark back when the desktop refuses', async () => {
		requestMarkTabUnread.mockResolvedValue({ success: false, error: 'Tab not found' });

		expect(await markTabUnreadThroughDesktop('session-1', 'tab-1', true)).toBe(false);

		expect(tab().hasUnread).toBeFalsy();
		expect(isHeld(false)).toBe(false);
		expect(toasts()).toMatchObject([
			{ title: 'Could not mark tab as unread', message: 'Tab not found' },
		]);
	});

	it('takes the value of the last frame when a mark on an unread tab fails', async () => {
		updateAiTab('session-1', 'tab-1', (t) => ({ ...t, hasUnread: true }));
		const reply = deferred();
		requestMarkTabUnread.mockReturnValue(reply.promise);

		const marked = markTabUnreadThroughDesktop('session-1', 'tab-1', true);
		isHeld(false);
		reply.resolve({ success: false });
		await marked;

		expect(tab().hasUnread).toBe(false);
		expect(isHeld(false)).toBe(false);
	});

	it('holds nothing for a tab marked read, even right after it was marked unread', async () => {
		await markTabUnreadThroughDesktop('session-1', 'tab-1', true);
		const read = markTabUnreadThroughDesktop('session-1', 'tab-1', false);

		expect(isHeld(true)).toBe(false);
		await read;
		expect(isHeld(true)).toBe(false);
		expect(tab().hasUnread).toBe(false);
	});
});
