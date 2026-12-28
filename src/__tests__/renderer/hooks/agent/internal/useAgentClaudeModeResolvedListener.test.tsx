import { describe, it, expect, vi, beforeEach } from 'vitest';
import { renderHook } from '@testing-library/react';
import {
	__resetAnnouncedProviderMode,
	useAgentClaudeModeResolvedListener,
} from '../../../../../renderer/hooks/agent/internal/useAgentClaudeModeResolvedListener';
import { useSessionStore } from '../../../../../renderer/stores/sessionStore';
import { useClaudeUsageStore } from '../../../../../renderer/stores/claudeUsageStore';
import { createMockSession } from '../../../../helpers/mockSession';

let handler: ((sessionId: string, resolution: any) => void) | undefined;

beforeEach(() => {
	handler = undefined;
	__resetAnnouncedProviderMode();
	useClaudeUsageStore.setState({ refresh: vi.fn().mockResolvedValue(undefined) } as any);
	(window as any).maestro = {
		...((window as any).maestro || {}),
		process: {
			onClaudeModeResolved: vi.fn((h: any) => {
				handler = h;
				return vi.fn();
			}),
		},
	};
});

describe('useAgentClaudeModeResolvedListener', () => {
	// Main saves the limit state on the agent, and the renderer saves whole agent
	// records. A process id this listener fails to map would put the old state back.
	it.each([
		['AI tab', 'sess-1-ai-tab-1'],
		['forced-parallel AI tab', 'sess-1-ai-tab-1-fp-1760000000000'],
		['legacy AI', 'sess-1-ai'],
		['terminal', 'sess-1-terminal'],
		['Auto Run', 'sess-1-batch-1760000000000'],
		['Cue assistant', 'sess-1-cue-assist-1760000000000'],
		['bare agent', 'sess-1'],
	])('stamps the limit state on the agent that owns a %s process', (_label, processId) => {
		const other = createMockSession({ id: 'sess-2' });
		useSessionStore.setState({
			sessions: [createMockSession({ id: 'sess-1' }), other],
		} as any);

		renderHook(() => useAgentClaudeModeResolvedListener());
		handler!(processId, { mode: 'api', reason: 'limit', configDirKey: '/c' });

		const [updated, untouched] = useSessionStore.getState().sessions;
		expect(updated.claudeInteractive).toEqual({
			mode: 'api',
			modeReason: 'limit',
			lastUsageSnapshotKey: '/c',
		});
		expect(untouched).toBe(other);
	});
});
