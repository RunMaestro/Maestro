import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
	renameTabThroughDesktop,
	starTabThroughDesktop,
} from '../../../renderer/services/desktopTabEdit';
import { useNotificationStore } from '../../../renderer/stores/notificationStore';
import { updateAiTab, useSessionStore } from '../../../renderer/stores/sessionStore';
import { onStarredSessionsChanged } from '../../../renderer/utils/starredSessions';
import { createMockAITab, createMockSession } from '../../helpers';

type Result = { success: boolean; error?: string };

const requestRenameTab = vi.fn<(...args: unknown[]) => Promise<Result>>();
const requestStarTab = vi.fn<(...args: unknown[]) => Promise<Result>>();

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
	window.maestro = {
		...window.maestro,
		web: { ...window.maestro.web, requestRenameTab, requestStarTab },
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
