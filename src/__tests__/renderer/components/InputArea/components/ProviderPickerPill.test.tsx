import { fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ProviderPickerPill } from '../../../../../renderer/components/InputArea/components/ProviderPickerPill';
import { useAgentStore } from '../../../../../renderer/stores/agentStore';
import { useSessionStore } from '../../../../../renderer/stores/sessionStore';
import { useStudioThreadsStore } from '../../../../../renderer/stores/studioThreadsStore';
import { mockTheme } from '../../../../helpers/mockTheme';
import type { Session } from '../../../../../renderer/types';

vi.mock('../../../../../renderer/stores/settingsStore', () => ({
	useSettingsStore: vi.fn((selector) => selector({ encoreFeatures: { studio: true } })),
	selectStudioEnabled: (s: { encoreFeatures: { studio?: boolean } }) =>
		s.encoreFeatures.studio === true,
}));

function makeSession(overrides: Partial<Session> = {}): Session {
	return {
		id: 'thread-1',
		sessionKind: 'conversation',
		name: 'New thread',
		toolType: 'claude-code',
		state: 'idle',
		cwd: '/repo',
		fullPath: '/repo',
		projectRoot: '/repo',
		createdAt: 1000,
		aiLogs: [],
		shellLogs: [],
		workLog: [],
		contextUsage: 0,
		inputMode: 'ai',
		aiPid: 0,
		terminalPid: 0,
		port: 3001,
		isLive: false,
		changedFiles: [],
		fileTree: [],
		fileExplorerExpanded: [],
		fileExplorerScrollPos: 0,
		shellCwd: '/repo',
		executionQueue: [],
		activeTimeMs: 0,
		aiTabs: [
			{
				id: 'tab-1',
				agentSessionId: 'claude-sess-1',
				name: null,
				starred: false,
				logs: [
					{ id: 'u1', timestamp: 1, source: 'user', text: 'Investigate flaky test' },
					{ id: 'a1', timestamp: 2, source: 'stdout', text: 'It races on startup.' },
				],
				inputValue: '',
				stagedImages: [],
				createdAt: 1000,
				state: 'idle',
			},
		],
		activeTabId: 'tab-1',
		closedTabHistory: [],
		filePreviewTabs: [],
		activeFileTabId: null,
		browserTabs: [],
		activeBrowserTabId: null,
		terminalTabs: [],
		activeTerminalTabId: null,
		unifiedTabOrder: [{ type: 'ai', id: 'tab-1' }],
		unifiedClosedTabHistory: [],
		tabGroups: [],
		activeGroupId: null,
		isGitRepo: true,
		...overrides,
	} as Session;
}

describe('ProviderPickerPill', () => {
	beforeEach(() => {
		useAgentStore.setState({
			availableAgents: [
				{ id: 'claude-code', name: 'Claude Code', command: 'claude', available: true } as any,
				{ id: 'codex', name: 'Codex', command: 'codex', available: true } as any,
				{ id: 'omp', name: 'OMP', command: 'omp', available: true } as any,
				{ id: 'terminal', name: 'Terminal', command: 'bash', available: true } as any,
			],
			agentsDetected: true,
		});
		useStudioThreadsStore.setState({ defaultCli: 'claude-code' });
	});

	it('switches CLI mid-thread, parks the outgoing session, and queues handoff context', () => {
		const session = makeSession();
		useSessionStore.setState({ sessions: [session], activeSessionId: session.id });

		render(<ProviderPickerPill theme={mockTheme} session={session} isTerminalMode={false} />);

		fireEvent.click(screen.getByRole('button', { name: /CLI provider: Claude Code/i }));
		expect(screen.getByRole('menu', { name: 'Choose CLI provider' })).toBeInTheDocument();
		expect(screen.queryByText('Terminal')).not.toBeInTheDocument();

		fireEvent.click(screen.getByRole('menuitemradio', { name: /Codex/i }));

		const updated = useSessionStore.getState().sessions[0];
		expect(updated.toolType).toBe('codex');
		expect(updated.aiTabs[0].providerSessions?.['claude-code']?.agentSessionId).toBe(
			'claude-sess-1'
		);
		expect(updated.aiTabs[0].agentSessionId).toBeNull();
		expect(updated.aiTabs[0].pendingMergedContext).toContain('Investigate flaky test');
		expect(updated.aiTabs[0].logs).toHaveLength(2);
	});

	it('disables switching while a turn is busy', () => {
		const busy = makeSession({ state: 'busy' });
		useSessionStore.setState({ sessions: [busy], activeSessionId: busy.id });

		render(<ProviderPickerPill theme={mockTheme} session={busy} isTerminalMode={false} />);

		expect(screen.getByRole('button', { name: /CLI provider: Claude Code/i })).toBeDisabled();
	});

	it('lets the user star another CLI as default without switching the active thread', () => {
		const session = makeSession();
		useSessionStore.setState({ sessions: [session], activeSessionId: session.id });

		render(<ProviderPickerPill theme={mockTheme} session={session} isTerminalMode={false} />);

		fireEvent.click(screen.getByRole('button', { name: /CLI provider: Claude Code/i }));
		fireEvent.click(screen.getByRole('button', { name: /Set Codex as default CLI/i }));

		expect(useStudioThreadsStore.getState().defaultCli).toBe('codex');
		expect(useSessionStore.getState().sessions[0].toolType).toBe('claude-code');
	});
});
