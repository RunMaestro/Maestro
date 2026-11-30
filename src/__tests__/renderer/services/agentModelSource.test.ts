/**
 * Tests for the agentModelSource service - the composer's quick model picker
 * setting the AGENT's model source the way Edit Agent > Models does: validated
 * against the saved sources, flushed to main before it resolves, and never left
 * hidden behind a tab's own saved target or its Auto model.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
	pickAgentModelSource,
	setAgentModelSource,
} from '../../../renderer/services/agentModelSource';
import { useSessionStore } from '../../../renderer/stores/sessionStore';
import { useSettingsStore } from '../../../renderer/stores/settingsStore';
import { useNotificationStore } from '../../../renderer/stores/notificationStore';
import type { Session } from '../../../renderer/types';

const OLLAMA = {
	id: 'ollama',
	name: 'Ollama',
	kind: 'ollama' as const,
	baseUrl: 'http://127.0.0.1:11434',
	enabled: true,
};
const DEEPSEEK = {
	type: 'source',
	endpointId: 'ollama',
	model: 'deepseek-v4.1-flash:cloud',
} as const;

function seed(overrides: Partial<Session> = {}): Session {
	const session = {
		id: 'agent-1',
		name: 'Agent',
		toolType: 'claude-code',
		aiTabs: [
			{ id: 'tab-1', customModel: 'auto', runOn: { type: 'provider' } },
			{ id: 'tab-2', customModel: 'auto', runOn: { type: 'provider' } },
		],
		...overrides,
	} as unknown as Session;
	useSessionStore.setState({ sessions: [session] });
	return session;
}

const stored = () => useSessionStore.getState().sessions[0];

beforeEach(() => {
	useSettingsStore.setState({ localModelEndpoints: [OLLAMA] });
	useNotificationStore.setState({ toasts: [] });
	vi.mocked(window.maestro.sessions.setMany).mockReset();
	vi.mocked(window.maestro.sessions.setMany).mockResolvedValue(undefined as never);
});

describe('setAgentModelSource', () => {
	it('stores the source on the agent and flushes it to main', async () => {
		seed();

		await expect(setAgentModelSource('agent-1', 'tab-1', DEEPSEEK)).resolves.toEqual({ ok: true });

		expect(stored().runOn).toEqual(DEEPSEEK);
		expect(window.maestro.sessions.setMany).toHaveBeenCalledWith(
			[expect.objectContaining({ id: 'agent-1', runOn: DEEPSEEK })],
			[]
		);
	});

	it("clears the picking tab's own target and Auto model, and only that tab's", async () => {
		seed();

		await setAgentModelSource('agent-1', 'tab-1', DEEPSEEK);

		const [picked, other] = stored().aiTabs;
		expect(picked.runOn).toBeUndefined();
		expect(picked.customModel).toBeUndefined();
		expect(other.runOn).toEqual({ type: 'provider' });
		expect(other.customModel).toBe('auto');
	});

	it("runs on the provider again, keeping the tab's model", async () => {
		seed({ runOn: DEEPSEEK });

		await setAgentModelSource('agent-1', 'tab-1', { type: 'provider' });

		expect(stored().runOn).toBeUndefined();
		expect(stored().aiTabs[0].customModel).toBe('auto');
	});

	it('refuses a source that is not saved, writing nothing', async () => {
		seed();

		const result = await setAgentModelSource('agent-1', 'tab-1', {
			type: 'source',
			endpointId: 'gone',
			model: 'x',
		});

		expect(result).toEqual({ ok: false, error: expect.stringContaining('"gone"') });
		expect(stored().runOn).toBeUndefined();
		expect(window.maestro.sessions.setMany).not.toHaveBeenCalled();
	});

	it('refuses a provider with no verified recipe', async () => {
		seed({ toolType: 'grok' } as Partial<Session>);

		const result = await setAgentModelSource('agent-1', 'tab-1', DEEPSEEK);

		expect(result.ok).toBe(false);
		expect(stored().runOn).toBeUndefined();
	});

	it('reports a flush main refused', async () => {
		seed();
		vi.mocked(window.maestro.sessions.setMany).mockRejectedValue(new Error('disk full'));

		await expect(setAgentModelSource('agent-1', 'tab-1', DEEPSEEK)).resolves.toEqual({
			ok: false,
			error: 'disk full',
		});
	});

	it('names an agent that is gone', async () => {
		useSessionStore.setState({ sessions: [] });

		await expect(setAgentModelSource('agent-1', 'tab-1', DEEPSEEK)).resolves.toEqual({
			ok: false,
			error: 'Agent not found',
		});
	});
});

describe('pickAgentModelSource', () => {
	it('tells the user why a pick was refused', async () => {
		seed();

		pickAgentModelSource('agent-1', 'tab-1', { type: 'source', endpointId: 'gone', model: 'x' });

		await vi.waitFor(() =>
			expect(useNotificationStore.getState().toasts).toEqual([
				expect.objectContaining({ title: 'Model source not changed' }),
			])
		);
	});
});
