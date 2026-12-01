/**
 * Tests for the tabModelSource service - the composer's quick model picker
 * setting ONE tab's model source through the validated `setTabSettings()`,
 * clearing an Auto model a source pick would otherwise be hidden behind, and
 * telling the user why a pick was refused.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

const { setTabSettings } = vi.hoisted(() => ({ setTabSettings: vi.fn() }));
vi.mock('../../../renderer/stores/tabStore', () => ({
	useTabStore: { getState: () => ({ setTabSettings }) },
}));

import { pickTabModelSource, setTabModelSource } from '../../../renderer/services/tabModelSource';
import { useSessionStore } from '../../../renderer/stores/sessionStore';
import { useNotificationStore } from '../../../renderer/stores/notificationStore';
import type { Session } from '../../../renderer/types';

const DEEPSEEK = {
	type: 'source',
	endpointId: 'ollama',
	model: 'deepseek-v4.1-flash:cloud',
} as const;

function seed(customModel?: string): void {
	useSessionStore.setState({
		sessions: [
			{
				id: 'agent-1',
				toolType: 'claude-code',
				aiTabs: [{ id: 'tab-1', customModel }],
			} as unknown as Session,
		],
	});
}

beforeEach(() => {
	setTabSettings.mockReset();
	setTabSettings.mockResolvedValue(undefined);
	useNotificationStore.setState({ toasts: [] });
});

describe('setTabModelSource', () => {
	it("writes the tab's own target, leaving its model alone", async () => {
		seed('opus');

		await setTabModelSource('agent-1', 'tab-1', DEEPSEEK);

		expect(setTabSettings).toHaveBeenCalledWith('agent-1', 'tab-1', { runOn: DEEPSEEK });
	});

	it('clears an Auto model when a source is picked, so the pick is not hidden', async () => {
		seed('auto');

		await setTabModelSource('agent-1', 'tab-1', DEEPSEEK);

		expect(setTabSettings).toHaveBeenCalledWith('agent-1', 'tab-1', {
			runOn: DEEPSEEK,
			model: null,
		});
	});

	it("keeps Auto for a pick of the provider's own models", async () => {
		seed('auto');

		await setTabModelSource('agent-1', 'tab-1', { type: 'provider' });

		expect(setTabSettings).toHaveBeenCalledWith('agent-1', 'tab-1', {
			runOn: { type: 'provider' },
		});
	});

	it("drops the tab's target with null, so it follows the agent again", async () => {
		seed();

		await setTabModelSource('agent-1', 'tab-1', null);

		expect(setTabSettings).toHaveBeenCalledWith('agent-1', 'tab-1', { runOn: null });
	});

	it('passes a refusal on to its caller', async () => {
		seed();
		setTabSettings.mockRejectedValue(new Error('Model sources are not available for SSH tabs.'));

		await expect(setTabModelSource('agent-1', 'tab-1', DEEPSEEK)).rejects.toThrow('SSH tabs');
	});
});

describe('pickTabModelSource', () => {
	it('tells the user why a pick was refused', async () => {
		seed();
		setTabSettings.mockRejectedValue(new Error('No source has the id "gone".'));

		pickTabModelSource('agent-1', 'tab-1', { type: 'source', endpointId: 'gone', model: 'x' });

		await vi.waitFor(() =>
			expect(useNotificationStore.getState().toasts).toEqual([
				expect.objectContaining({ title: 'Model source not changed' }),
			])
		);
	});
});
