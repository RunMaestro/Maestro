import { beforeEach, describe, expect, it, vi } from 'vitest';
import { announceAuthFailure } from '../../../renderer/services/signInPrompt';
import { useNotificationStore } from '../../../renderer/stores/notificationStore';
import { useSessionStore } from '../../../renderer/stores/sessionStore';
import { useSettingsStore } from '../../../renderer/stores/settingsStore';
import { createMockAITab, createMockSession } from '../../helpers';

vi.mock('../../../renderer/stores/authOutageStore', () => ({
	reportAuthFailure: () => ({ opened: true, providerKey: 'claude' }),
}));

describe('an expired login in Studio', () => {
	beforeEach(() => {
		useSettingsStore.setState((s) => ({ encoreFeatures: { ...s.encoreFeatures, studio: true } }));
		useNotificationStore.setState({ toasts: [] });
		useSessionStore.setState({
			sessions: [
				createMockSession({
					id: 's',
					aiTabs: [createMockAITab({ id: 'open' }), createMockAITab({ id: 'behind' })],
					activeTabId: 'open',
				}),
			],
			activeSessionId: 's',
		});
	});

	it.each([
		['is said in the tab that is open', 'open', 0],
		['is said in a notice when another tab of the open agent failed', 'behind', 1],
	])('%s', (_name, tabId, notices) => {
		announceAuthFailure({ sessionId: 's', tabId, message: 'expired' });
		expect(useNotificationStore.getState().toasts).toHaveLength(notices);
	});
});
