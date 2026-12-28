/**
 * The one refresh behind the header menu, the command palette, and `maestro-cli tab refresh`. A
 * refresh that reloaded nothing must say so: the CLI caller has only the result to go by.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import type {} from '../../../renderer/global';
import { createMockSession } from '../../helpers/mockSession';
import { createMockAITab } from '../../helpers/mockTab';

vi.mock('../../../renderer/stores/notificationStore', async (importOriginal) => ({
	...(await importOriginal<typeof import('../../../renderer/stores/notificationStore')>()),
	notifyToast: vi.fn(),
}));

import {
	refreshTabFromExternalSession,
	runRemoteSessionRefresh,
} from '../../../renderer/services/ompSessionImporter';
import { notifyToast } from '../../../renderer/stores/notificationStore';
import { useSessionStore } from '../../../renderer/stores/sessionStore';

const REQUEST = { action: 'refresh', sessionId: 'a1', tabId: 't1' } as const;
const refreshExternalSession = vi.fn();

function seed(tab: Parameters<typeof createMockAITab>[0] = {}) {
	useSessionStore.setState({
		sessions: [
			createMockSession({
				id: 'a1',
				aiTabs: [createMockAITab({ id: 't1', agentSessionId: 'sess-1', logs: [], ...tab })],
				activeTabId: 't1',
			}),
		],
	});
}

beforeEach(() => {
	vi.clearAllMocks();
	(window.maestro as unknown as Record<string, unknown>).ompWorkbench = { refreshExternalSession };
	seed();
});

describe('runRemoteSessionRefresh', () => {
	it('loads the transcript into the tab and reports it without a toast', async () => {
		const logs = [{ id: 'm1', timestamp: 1, source: 'user', text: 'from the CLI' }];
		refreshExternalSession.mockResolvedValue({
			ok: true,
			changed: true,
			ambiguous: false,
			messageCount: 1,
			logs,
		});
		expect(await runRemoteSessionRefresh(REQUEST)).toEqual({
			success: true,
			changed: true,
			messageCount: 1,
		});
		expect(useSessionStore.getState().sessions[0].aiTabs[0].logs).toEqual(logs);
		expect(notifyToast).not.toHaveBeenCalled();
	});

	it('refuses a busy tab and a tab with no provider session without reading disk', async () => {
		seed({ state: 'busy' });
		expect(await runRemoteSessionRefresh(REQUEST)).toMatchObject({
			success: false,
			error: expect.stringContaining('current turn'),
		});
		seed({ agentSessionId: null });
		expect(await runRemoteSessionRefresh(REQUEST)).toMatchObject({
			success: false,
			error: expect.stringContaining('no provider session'),
		});
		expect(refreshExternalSession).not.toHaveBeenCalled();
	});
});

describe('refreshTabFromExternalSession', () => {
	it('does not claim success when nothing was found on disk', async () => {
		refreshExternalSession.mockResolvedValue({
			ok: false,
			changed: false,
			ambiguous: false,
			messageCount: 0,
		});
		expect(await refreshTabFromExternalSession('a1', 't1')).toBe(false);
		expect(notifyToast).toHaveBeenCalledOnce();
		expect(notifyToast).toHaveBeenCalledWith(expect.objectContaining({ title: 'Refresh Skipped' }));
	});
});
