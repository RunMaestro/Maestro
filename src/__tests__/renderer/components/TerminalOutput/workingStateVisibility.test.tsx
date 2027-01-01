// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen } from '@testing-library/react';
import React from 'react';

vi.mock('react-markdown', () => ({
	default: ({ children }: { children: string }) => (
		<div data-testid="react-markdown">{children}</div>
	),
}));
vi.mock('remark-gfm', () => ({ default: () => {} }));
vi.mock('react-syntax-highlighter', () => ({
	Prism: ({ children }: { children: string }) => <pre>{children}</pre>,
}));
vi.mock('react-syntax-highlighter/dist/esm/styles/prism', () => ({ oneDark: {} }));
vi.mock('dompurify', () => ({ default: { sanitize: (html: string) => html } }));

import { TerminalOutput } from '../../../../renderer/components/TerminalOutput';
import { LayerStackProvider } from '../../../../renderer/contexts/LayerStackContext';
import { useSessionStore } from '../../../../renderer/stores/sessionStore';
import { useSettingsStore } from '../../../../renderer/stores/settingsStore';
import { createMockSession } from '../../../helpers/mockSession';
import { createMockAITab } from '../../../helpers/mockTab';
import type { LogEntry, Session, Theme } from '../../../../renderer/types';

const theme: Theme = {
	id: 'test',
	name: 'Test',
	mode: 'dark',
	colors: {
		bgMain: '#111111',
		bgSidebar: '#161616',
		bgActivity: '#1e1e1e',
		textMain: '#f0f0f0',
		textDim: '#888888',
		accent: '#6366f1',
		accentDim: '#4f46e5',
		accentText: '#ffffff',
		accentForeground: '#ffffff',
		border: '#333333',
		success: '#22c55e',
		warning: '#eab308',
		error: '#ef4444',
	},
};

function makeTerminalProps(session: Session, overrides: Record<string, unknown> = {}) {
	return {
		session,
		theme,
		fontFamily: 'monospace',
		activeFocus: 'main' as const,
		outputSearchOpen: false,
		outputSearchQuery: '',
		outputSearchRegex: false,
		setOutputSearchOpen: vi.fn(),
		setOutputSearchQuery: vi.fn(),
		setOutputSearchRegex: vi.fn(),
		setActiveFocus: vi.fn(),
		setLightboxImage: vi.fn(),
		inputRef: { current: null },
		logsEndRef: { current: null },
		maxOutputLines: 500,
		...overrides,
	};
}

function renderTerminal(session: Session, overrides: Record<string, unknown> = {}) {
	return render(
		<LayerStackProvider>
			<TerminalOutput {...makeTerminalProps(session, overrides)} />
		</LayerStackProvider>
	);
}

describe('TerminalOutput WorkingStatePanel visibility and tool-row rules', () => {
	beforeEach(() => {
		window.localStorage?.clear();
		useSessionStore.setState({ sessions: [], activeSessionId: '' });
		useSettingsStore.setState({
			showToolCalls: true,
			showAgentTaskListBar: false,
			encoreFeatures: { studio: false },
		} as never);
	});

	afterEach(() => {
		useSessionStore.setState({ sessions: [], activeSessionId: '' });
	});

	it('does not fold normal tool rows and keeps unrelated *_focus tools visible in the transcript', () => {
		const logs: LogEntry[] = [
			{ id: 'u1', timestamp: 1000, source: 'user', text: 'Run tests' },
			{
				id: 'cmd-fail',
				timestamp: 1100,
				source: 'tool',
				text: 'Bash',
				metadata: {
					toolState: {
						status: 'error',
						input: { command: 'npm test', description: 'Run npm test' },
					},
				},
			},
			{
				id: 'desktop-focus',
				timestamp: 1200,
				source: 'tool',
				text: 'mcp__desktop__set_focus',
				metadata: {
					toolState: {
						status: 'completed',
						input: { focus: 'Editor', windowId: 7 },
					},
				},
			},
			{
				id: 'meta-focus',
				timestamp: 1300,
				source: 'tool',
				text: 'update_focus',
				metadata: {
					toolState: {
						status: 'completed',
						input: { focus: 'Investigating test failure' },
					},
				},
			},
		];
		const tab = createMockAITab({ id: 'tab-1', state: 'busy', logs, thinkingStartTime: 1000 });
		const session = createMockSession({
			id: 'sess-1',
			inputMode: 'ai',
			aiTabs: [tab],
			activeTabId: tab.id,
		});
		useSessionStore.setState({ sessions: [session], activeSessionId: session.id });

		renderTerminal(session);

		// Failed Bash tool and unrelated mcp__desktop__set_focus both remain visible.
		expect(screen.getByText('Bash')).toBeInTheDocument();
		expect(screen.getByText('mcp__desktop__set_focus')).toBeInTheDocument();
		// Pure update_focus meta call is surfaced in the live panel, not duplicated as a raw tool row.
		expect(screen.queryByText('update_focus')).not.toBeInTheDocument();
		expect(screen.getByTestId('working-state-focus-label')).toHaveTextContent(
			'Investigating test failure'
		);
		// Default layout omits the inline timer because ThinkingStatusPill owns it.
		expect(screen.queryByTestId('working-state-elapsed')).not.toBeInTheDocument();
	});

	it('does not render WorkingStatePanel in terminal input mode', () => {
		const tab = createMockAITab({
			id: 'tab-1',
			state: 'busy',
			logs: [{ id: 'u1', timestamp: 1000, source: 'user', text: 'Work' }],
		});
		const session = createMockSession({
			id: 'sess-term',
			inputMode: 'terminal',
			aiTabs: [tab],
			activeTabId: tab.id,
		});
		useSessionStore.setState({ sessions: [session], activeSessionId: session.id });

		renderTerminal(session);

		expect(screen.queryByTestId('working-state-panel')).not.toBeInTheDocument();
	});

	it('suppresses the inline checklist card when the docked AgentTaskListBar setting is enabled', () => {
		useSettingsStore.setState({
			showToolCalls: false,
			showAgentTaskListBar: true,
			encoreFeatures: { studio: false },
		} as never);
		const tab = createMockAITab({
			id: 'tab-1',
			state: 'busy',
			logs: [
				{ id: 'u1', timestamp: 1000, source: 'user', text: 'Work' },
				{
					id: 'steps-1',
					timestamp: 1100,
					source: 'tool',
					text: 'update_steps',
					metadata: {
						toolState: {
							status: 'completed',
							input: { steps: [{ title: 'Ship patch', status: 'in_progress' }] },
						},
					},
				},
			],
		});
		const session = createMockSession({
			id: 'sess-dock',
			inputMode: 'ai',
			aiTabs: [tab],
			activeTabId: tab.id,
		});
		useSessionStore.setState({ sessions: [session], activeSessionId: session.id });

		renderTerminal(session);

		expect(screen.getByTestId('working-state-panel')).toBeInTheDocument();
		expect(screen.queryByTestId('working-state-steps-card')).not.toBeInTheDocument();
		expect(screen.getByTestId('working-state-focus-label')).toHaveTextContent('Ship patch');
	});

	it('keeps update_focus visible when output search is active', () => {
		const tab = createMockAITab({
			id: 'tab-1',
			state: 'busy',
			logs: [
				{ id: 'u1', timestamp: 1000, source: 'user', text: 'Work' },
				{
					id: 'meta-focus',
					timestamp: 1100,
					source: 'tool',
					text: 'update_focus',
					metadata: {
						toolState: {
							status: 'completed',
							input: { focus: 'Checking parser' },
						},
					},
				},
			],
		});
		const session = createMockSession({
			id: 'sess-search',
			inputMode: 'ai',
			aiTabs: [tab],
			activeTabId: tab.id,
		});
		useSessionStore.setState({ sessions: [session], activeSessionId: session.id });

		renderTerminal(session, { outputSearchOpen: true, outputSearchQuery: 'parser' });

		expect(screen.getByText('update_focus')).toBeInTheDocument();
	});
});
