import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { requestQuickAgentAutoNaming } from '../../../renderer/services/quickAgentAutoNaming';
import { useSessionStore } from '../../../renderer/stores/sessionStore';
import type { Session } from '../../../renderer/types';

function makeSession(overrides: Partial<Session> = {}): Session {
	return {
		id: 'sess-1',
		name: 'Build a weather widget',
		toolType: 'codex',
		state: 'busy',
		cwd: '/Users/alice/Maestro/build-a-weather-widget',
		fullPath: '/Users/alice/Maestro/build-a-weather-widget',
		projectRoot: '/Users/alice/Maestro/build-a-weather-widget',
		shellCwd: '/Users/alice/Maestro/build-a-weather-widget',
		autoRunFolderPath: '/Users/alice/Maestro/build-a-weather-widget/Auto Run Docs',
		...overrides,
	} as Session;
}

describe('requestQuickAgentAutoNaming', () => {
	const originalTabNaming = (window.maestro as any).tabNaming;
	const originalFs = (window.maestro as any).fs;

	beforeEach(() => {
		useSessionStore.setState({ sessions: [makeSession()], activeSessionId: 'sess-1' });
	});

	afterEach(() => {
		(window.maestro as any).tabNaming = originalTabNaming;
		(window.maestro as any).fs = originalFs;
		useSessionStore.setState({ sessions: [], activeSessionId: '' });
		vi.restoreAllMocks();
	});

	it('updates the agent name immediately while busy and renames the folder once the turn finishes', async () => {
		const suggestMock = vi.fn().mockResolvedValue({
			name: 'Weather Widget',
			workingDir: '/Users/alice/Maestro/weather-widget',
			matchedExisting: false,
			source: 'ai',
		});
		const renameMock = vi.fn().mockResolvedValue(undefined);
		const statMock = vi.fn().mockRejectedValue(new Error('ENOENT'));

		(window.maestro as any).tabNaming = { suggestAgentWorkspace: suggestMock };
		(window.maestro as any).fs = { ...originalFs, rename: renameMock, stat: statMock };

		requestQuickAgentAutoNaming({
			sessionId: 'sess-1',
			initialName: 'Build a weather widget',
			initialWorkingDir: '/Users/alice/Maestro/build-a-weather-widget',
			prompt: 'Build a weather widget',
			agentType: 'codex',
			baseWorkingFolder: '~/Maestro',
			autoName: true,
			autoFolder: true,
		});

		await vi.waitFor(() => {
			expect(useSessionStore.getState().sessions[0].name).toBe('Weather Widget');
		});

		// Still busy: directory rename must wait so mid-turn paths don't break.
		expect(renameMock).not.toHaveBeenCalled();
		expect(useSessionStore.getState().sessions[0].cwd).toBe(
			'/Users/alice/Maestro/build-a-weather-widget'
		);

		// Transition session to idle -> deferred folder rename runs automatically.
		useSessionStore
			.getState()
			.setSessions((prev) => prev.map((s) => (s.id === 'sess-1' ? { ...s, state: 'idle' } : s)));

		await vi.waitFor(() => {
			expect(renameMock).toHaveBeenCalledWith(
				'/Users/alice/Maestro/build-a-weather-widget',
				'/Users/alice/Maestro/weather-widget'
			);
		});

		const updated = useSessionStore.getState().sessions[0];
		expect(updated.cwd).toBe('/Users/alice/Maestro/weather-widget');
		expect(updated.fullPath).toBe('/Users/alice/Maestro/weather-widget');
		expect(updated.projectRoot).toBe('/Users/alice/Maestro/weather-widget');
		expect(updated.shellCwd).toBe('/Users/alice/Maestro/weather-widget');
	});

	it('respects a manual user rename that happened before AI responded', async () => {
		let resolveSuggestion!: (v: any) => void;
		const suggestMock = vi.fn(
			() =>
				new Promise((resolve) => {
					resolveSuggestion = resolve;
				})
		);
		(window.maestro as any).tabNaming = { suggestAgentWorkspace: suggestMock };

		requestQuickAgentAutoNaming({
			sessionId: 'sess-1',
			initialName: 'Build a weather widget',
			initialWorkingDir: '/Users/alice/Maestro/build-a-weather-widget',
			prompt: 'Build a weather widget',
			agentType: 'codex',
			baseWorkingFolder: '~/Maestro',
			autoName: true,
			autoFolder: false,
		});

		// User manually renames the agent while AI is thinking.
		useSessionStore
			.getState()
			.setSessions((prev) =>
				prev.map((s) => (s.id === 'sess-1' ? { ...s, name: 'My Custom Name' } : s))
			);

		resolveSuggestion({
			name: 'Weather Widget',
			workingDir: '/Users/alice/Maestro/weather-widget',
			matchedExisting: false,
			source: 'ai',
		});

		await new Promise((r) => setTimeout(r, 10));
		expect(useSessionStore.getState().sessions[0].name).toBe('My Custom Name');
	});
});
