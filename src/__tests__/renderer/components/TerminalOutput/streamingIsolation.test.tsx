// @vitest-environment jsdom
/**
 * Regression tests for MainPanel / TerminalOutput streaming isolation:
 * 1. Streaming log chunks into `activeTab.logs` passes `mainPanelChromeEquality`
 *    (0 MainPanel chrome re-renders) while `TerminalOutput` subscribes narrowly
 *    and renders the new chunk immediately.
 * 2. Clearing logs and switching tabs immediately update `TerminalOutput`.
 * 3. Standalone rendering (when `useSessionStore` does not contain the session)
 *    falls back seamlessly to `props.session`.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, act, fireEvent } from '@testing-library/react';
import React from 'react';
import { useStoreWithEqualityFn } from 'zustand/traditional';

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
import { AgentTaskListBar } from '../../../../renderer/components/AgentTaskListBar';
import { AITab } from '../../../../renderer/components/TabBar/AITab';
import { AITabOverlayMenu } from '../../../../renderer/components/TabBar/AITabOverlayMenu';
import { TabBar } from '../../../../renderer/components/TabBar/TabBar';
import { MainPanelHeader } from '../../../../renderer/components/MainPanel/MainPanelHeader';
import { OmpPowerStatusBar } from '../../../../renderer/components/OmpWorkbench/OmpPowerStatusBar';
import { OmpStudioHeaderIndicators } from '../../../../renderer/components/OmpWorkbench/OmpStudioHeaderIndicators';
import { hasAnyThinkingSessionForPhone } from '../../../../renderer/components/InputArea/InputArea';
import { buildThinkingItems } from '../../../../renderer/utils/thinkingItems';
import { useComposerInputStore } from '../../../../renderer/stores/composerInputStore';
import { useModalStore } from '../../../../renderer/stores/modalStore';
import { GitStatusProvider } from '../../../../renderer/contexts/GitStatusContext';
import { LayerStackProvider } from '../../../../renderer/contexts/LayerStackContext';
import {
	useSessionStore,
	selectActiveSession,
	updateAiTab,
} from '../../../../renderer/stores/sessionStore';
import { useSettingsStore } from '../../../../renderer/stores/settingsStore';
import { useRetryStore } from '../../../../renderer/stores/retryStore';
import { mainPanelChromeEquality } from '../../../../renderer/stores/sessionEquality';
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

function makeTerminalProps(session: Session) {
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
	};
}

describe('MainPanel / TerminalOutput streaming isolation', () => {
	beforeEach(() => {
		window.localStorage?.clear();
		useSessionStore.setState({ sessions: [], activeSessionId: '' });
	});

	afterEach(() => {
		useSessionStore.setState({ sessions: [], activeSessionId: '' });
		useRetryStore.setState({ retries: {}, outages: {} });
	});

	it.each([false, true])(
		'opens the retrying tab from its queue wait note (closed: %s)',
		(closed) => {
			const active = createMockAITab({ id: 'waiting-tab' });
			const retrying = createMockAITab({ id: 'retrying-tab', name: 'Provider recovery' });
			const session = createMockSession({
				id: 'retry-navigation',
				inputMode: 'ai',
				activeTabId: active.id,
				aiTabs: closed ? [active] : [active, retrying],
				orphanedThinkingTabs: closed ? [retrying] : [],
				executionQueue: [
					{ id: 'waiting-item', timestamp: 1, tabId: active.id, type: 'message', text: 'Continue' },
				],
			});
			const key = `${session.id}:${retrying.id}`;
			useSessionStore.setState({ sessions: [session], activeSessionId: session.id });
			useRetryStore.setState({
				retries: {
					[key]: {
						key,
						sessionId: session.id,
						tabId: retrying.id,
						outageId: 'outage',
						strategy: 'availability',
						mode: 'resend',
						status: 'scheduled',
						attempt: 0,
						startedAt: 1,
						nextRetryAt: 30001,
						lastMessage: 'Provider unavailable',
					},
				},
			});
			const { getByRole } = render(
				<LayerStackProvider>
					<TerminalOutput {...makeTerminalProps(session)} />
				</LayerStackProvider>
			);
			fireEvent.click(getByRole('button', { name: 'Waiting: auto-retry on Provider recovery' }));
			const updated = useSessionStore.getState().sessions[0];
			expect(updated.activeTabId).toBe(retrying.id);
			expect(updated.aiTabs.some((tab) => tab.id === retrying.id)).toBe(true);
			expect(updated.executionQueue).toEqual(session.executionQueue);
			expect(useRetryStore.getState().retries[key].status).toBe('scheduled');
		}
	);

	it('updates TerminalOutput on streaming chunks while a MainPanel chrome subscriber does 0 re-renders', () => {
		const tab1 = createMockAITab({
			id: 'tab-1',
			logs: [{ id: 'u-1', timestamp: 1000, source: 'user', text: 'Hello agent' }],
		});
		const tab2 = createMockAITab({
			id: 'tab-2',
			logs: [{ id: 'u-2', timestamp: 2000, source: 'user', text: 'Second tab prompt' }],
		});
		const session = createMockSession({
			id: 'sess-stream',
			inputMode: 'ai',
			aiTabs: [tab1, tab2],
			activeTabId: tab1.id,
		});
		useSessionStore.setState({ sessions: [session], activeSessionId: session.id });

		let chromeRenders = 0;
		function ChromeHost() {
			chromeRenders++;
			const activeSession = useStoreWithEqualityFn(
				useSessionStore,
				selectActiveSession,
				mainPanelChromeEquality
			);
			if (!activeSession) return null;
			return <TerminalOutput {...makeTerminalProps(activeSession)} />;
		}

		const { container } = render(
			<LayerStackProvider>
				<ChromeHost />
			</LayerStackProvider>
		);
		expect(chromeRenders).toBe(1);
		expect(container.textContent).toContain('Hello agent');

		// Stream chunk 1 (append stdout entry)
		act(() => {
			updateAiTab(session.id, tab1.id, (tab) => ({
				...tab,
				logs: [
					...tab.logs,
					{ id: 'a-1', timestamp: 1100, source: 'stdout', text: 'Streamed chunk 1' },
				],
			}));
		});
		expect(chromeRenders).toBe(1);
		expect(container.textContent).toContain('Streamed chunk 1');

		// Stream chunk 2 (tail-update existing stdout entry)
		act(() => {
			updateAiTab(session.id, tab1.id, (tab) => ({
				...tab,
				logs: [
					...tab.logs.slice(0, -1),
					{ ...tab.logs[tab.logs.length - 1], text: 'Streamed chunk 1 + chunk 2' },
				],
			}));
		});
		expect(chromeRenders).toBe(1);
		expect(container.textContent).toContain('Streamed chunk 1 + chunk 2');

		// Switching tabs DOES re-render chrome and updates TerminalOutput to tab-2
		act(() => {
			useSessionStore.setState((prev) => ({
				sessions: prev.sessions.map((s) =>
					s.id === session.id ? { ...s, activeTabId: tab2.id } : s
				),
			}));
		});
		expect(chromeRenders).toBe(2);
		expect(container.textContent).toContain('Second tab prompt');

		// Clearing logs updates TerminalOutput immediately
		act(() => {
			updateAiTab(session.id, tab2.id, (tab) => ({ ...tab, logs: [] }));
		});
		expect(container.querySelectorAll('[data-log-id]').length).toBe(0);
	});

	it('falls back seamlessly to props.session when session is not in useSessionStore', () => {
		const tab = createMockAITab({
			id: 'standalone-tab',
			logs: [{ id: 'log-s1', timestamp: 1000, source: 'user', text: 'Standalone prop message' }],
		});
		const session = createMockSession({
			id: 'standalone-sess',
			inputMode: 'ai',
			aiTabs: [tab],
			activeTabId: tab.id,
		});

		// Store is intentionally empty (simulating isolated unit test)
		const { container } = render(
			<LayerStackProvider>
				<TerminalOutput {...makeTerminalProps(session)} />
			</LayerStackProvider>
		);
		expect(container.textContent).toContain('Standalone prop message');
	});

	it('updates AgentTaskListBar on in-place edits to earlier TodoWrite rows while MainPanel chrome stays at 0 re-renders', () => {
		useSettingsStore.setState({ showAgentTaskListBar: true });
		const todoRow: LogEntry = {
			id: 'tool-todo-1',
			timestamp: 1000,
			source: 'tool',
			text: 'TodoWrite',
			metadata: {
				toolState: {
					status: 'completed',
					input: {
						todos: [
							{ content: 'Write fix', status: 'in_progress' },
							{ content: 'Run tests', status: 'pending' },
						],
					},
				},
			},
		};
		const tailStdout: LogEntry = {
			id: 'stdout-tail',
			timestamp: 1100,
			source: 'stdout',
			text: 'Working on it...',
		};
		const tab1 = createMockAITab({ id: 'tab-todo', logs: [todoRow, tailStdout] });
		const session = createMockSession({
			id: 'sess-todo',
			inputMode: 'ai',
			aiTabs: [tab1],
			activeTabId: tab1.id,
		});
		useSessionStore.setState({ sessions: [session], activeSessionId: session.id });

		let chromeRenders = 0;
		function ChromeWithTaskBar() {
			chromeRenders++;
			const activeSession = useStoreWithEqualityFn(
				useSessionStore,
				selectActiveSession,
				mainPanelChromeEquality
			);
			const activeTab = activeSession?.aiTabs[0];
			if (!activeSession || !activeTab) return null;
			return (
				<AgentTaskListBar
					theme={theme}
					logs={activeTab.logs}
					tabKey={`${activeSession.id}:${activeTab.id}`}
				/>
			);
		}

		const { container } = render(<ChromeWithTaskBar />);
		expect(chromeRenders).toBe(1);
		expect(container.textContent).toContain('Write fix (0/2)');

		// Update the EARLIER TodoWrite row in-place while another row remains at the tail
		act(() => {
			updateAiTab(session.id, tab1.id, (tab) => ({
				...tab,
				logs: [
					{
						...tab.logs[0],
						metadata: {
							toolState: {
								status: 'completed',
								input: {
									todos: [
										{ content: 'Write fix', status: 'completed' },
										{ content: 'Run tests', status: 'in_progress' },
									],
								},
							},
						},
					},
					tab.logs[1],
				],
			}));
		});
		expect(chromeRenders).toBe(1);
		expect(container.textContent).toContain('Run tests (1/2)');

		// Clearing logs hides AgentTaskListBar immediately while MainPanel chrome stays frozen
		act(() => {
			updateAiTab(session.id, tab1.id, (tab) => ({ ...tab, logs: [] }));
		});
		expect(chromeRenders).toBe(1);
		expect(container.querySelector('[data-testid="agent-task-list-bar"]')).toBeNull();
	});

	it('enables Summarize and Continue in TabBar overlay after a log-only 4 -> 5 refresh', () => {
		const initialLogs: LogEntry[] = Array.from({ length: 4 }, (_, i) => ({
			id: `log-${i}`,
			timestamp: 1000 + i * 100,
			source: i % 2 === 0 ? 'user' : 'stdout',
			text: `Message ${i}`,
		}));
		const tab1 = createMockAITab({
			id: 'tab-refresh',
			agentSessionId: 'agent-sess-1',
			logs: initialLogs,
		});
		const session = createMockSession({
			id: 'sess-refresh',
			inputMode: 'ai',
			aiTabs: [tab1],
			activeTabId: tab1.id,
		});
		useSessionStore.setState({ sessions: [session], activeSessionId: session.id });

		const onSummarizeAndContinue = vi.fn();
		const onCopyContext = vi.fn();
		const onPublishGist = vi.fn();
		const onExportHtml = vi.fn();

		// Render TabBar with frozen chrome snapshot (4 logs) and AITabOverlayMenu directly
		// receiving the same chrome snapshot tab while sessionStore advances to 5 logs.
		const { container: tabBarContainer } = render(
			<TabBar
				tabs={[tab1]}
				activeTabId={tab1.id}
				theme={theme}
				sessionId={session.id}
				onTabSelect={vi.fn()}
				onTabClose={vi.fn()}
				onNewTab={vi.fn()}
				onSummarizeAndContinue={onSummarizeAndContinue}
				onCopyContext={onCopyContext}
				onPublishGist={onPublishGist}
				onExportHtml={onExportHtml}
				ghCliAvailable
			/>
		);
		expect(tabBarContainer.querySelector('[data-tab-id="tab-refresh"]')).not.toBeNull();

		const { getByText, queryByText } = render(
			<AITabOverlayMenu
				tab={tab1}
				tabId={tab1.id}
				sessionId={session.id}
				theme={theme}
				showCopied={false}
				onCloseOverlay={vi.fn()}
				onCopySessionId={vi.fn()}
				onCopyDeepLink={vi.fn()}
				onSelect={vi.fn()}
				onClose={vi.fn()}
				onRename={vi.fn()}
				onSummarizeAndContinue={onSummarizeAndContinue}
				onCopyContext={onCopyContext}
				onExportHtml={onExportHtml}
				onPublishGist={onPublishGist}
			/>
		);
		expect(queryByText('Context: Compact')).toBeNull();

		// Log-only refresh brings tab from 4 -> 5 entries in sessionStore without changing tab prop
		act(() => {
			updateAiTab(session.id, tab1.id, (tab) => ({
				...tab,
				logs: [
					...tab.logs,
					{ id: 'log-4', timestamp: 1500, source: 'user', text: 'Fifth message' },
				],
			}));
		});

		const compactItem = getByText('Context: Compact');
		fireEvent.click(compactItem);
		expect(onSummarizeAndContinue).toHaveBeenCalledWith(tab1.id);
	});

	it('restores live scrollTop/isAtBottom from sessionStore when TerminalOutput remounts with stale chrome props', () => {
		const logs: LogEntry[] = Array.from({ length: 25 }, (_, i) => ({
			id: `scroll-log-${i}`,
			timestamp: 1000 + i * 100,
			source: i % 2 === 0 ? 'user' : 'stdout',
			text: `Scroll message ${i}`,
		}));
		const staleChromeTab = createMockAITab({
			id: 'tab-pianola',
			logs,
			scrollTop: 0,
			isAtBottom: true,
		});
		const staleChromeSession = createMockSession({
			id: 'sess-pianola',
			inputMode: 'ai',
			aiTabs: [staleChromeTab],
			activeTabId: staleChromeTab.id,
		});
		// Store holds the live scrolled-up position while chrome snapshot still has isAtBottom: true
		const liveSession: Session = {
			...staleChromeSession,
			aiTabs: [{ ...staleChromeTab, scrollTop: 420, isAtBottom: false }],
		};
		useSessionStore.setState({ sessions: [liveSession], activeSessionId: liveSession.id });

		// Remount TerminalOutput with stale chrome props (simulating return from Pianola dashboard)
		const { container } = render(
			<LayerStackProvider>
				<TerminalOutput
					{...makeTerminalProps(staleChromeSession)}
					initialScrollTop={staleChromeTab.scrollTop}
					initialIsAtBottom={staleChromeTab.isAtBottom}
				/>
			</LayerStackProvider>
		);
		// Because live store has isAtBottom: false & scrollTop: 420, TerminalOutput opens
		// with the full restore window (25 rows) rather than clamping to the 10-row bottom slice.
		expect(container.querySelectorAll('[data-log-id]').length).toBe(25);
	});

	it('updates open MainPanelHeader Context Details conversation stats live as logs arrive', () => {
		const tab1 = createMockAITab({
			id: 'tab-ctx',
			agentSessionId: 'ctx-agent-1',
			logs: [
				{ id: 'u-1', timestamp: 1000, source: 'user', text: 'First question' },
				{ id: 'a-1', timestamp: 2000, source: 'stdout', text: 'First answer' },
			],
			usageStats: {
				inputTokens: 500,
				outputTokens: 200,
				cacheReadInputTokens: 0,
				cacheCreationInputTokens: 0,
				totalCostUsd: 0.01,
				contextWindow: 200_000,
			},
		});
		const staleChromeSession = createMockSession({
			id: 'sess-ctx',
			inputMode: 'ai',
			aiTabs: [tab1],
			activeTabId: tab1.id,
		});
		useSessionStore.setState({
			sessions: [staleChromeSession],
			activeSessionId: staleChromeSession.id,
		});

		const { container } = render(
			<GitStatusProvider sessions={[]} activeSessionId={staleChromeSession.id}>
				<MainPanelHeader
					activeSession={staleChromeSession}
					activeTab={tab1}
					theme={theme}
					gitInfo={null}
					activeTabContextWindow={200_000}
					activeTabContextTokens={700}
					activeTabContextUsage={1}
					isCurrentSessionAutoMode={false}
					isCurrentSessionStopping={false}
					currentSessionBatchState={null}
					isWorktreeChild={false}
					activeFileTabId={null}
					refreshGitStatus={vi.fn(async () => {})}
					handleViewGitDiff={vi.fn(async () => {})}
					getContextColor={() => theme.colors.accent}
					setAgentSessionsOpen={vi.fn()}
					setMemoryViewerOpen={vi.fn()}
					setActiveAgentSessionId={vi.fn()}
					hasCapability={() => true}
				/>
			</GitStatusProvider>
		);

		const gauge = container.querySelector('[data-testid="header-context-widget"]') as HTMLElement;
		expect(gauge).not.toBeNull();
		fireEvent.mouseEnter(gauge);

		const popover = container.querySelector('[data-context-details]') as HTMLElement;
		expect(popover).not.toBeNull();
		expect(popover.textContent).toContain('Messages2');

		// Push two more messages into sessionStore while popover stays open (props unchanged)
		act(() => {
			updateAiTab(staleChromeSession.id, tab1.id, (tab) => ({
				...tab,
				logs: [
					...tab.logs,
					{ id: 'u-2', timestamp: 3000, source: 'user', text: 'Second question' },
					{ id: 'a-2', timestamp: 4000, source: 'stdout', text: 'Second answer' },
				],
			}));
		});

		expect(popover.textContent).toContain('Messages4');
	});

	it('updates MainPanelHeader cost and context usage live from sessionStore while chrome props stay frozen', () => {
		const tab1 = createMockAITab({
			id: 'tab-usage-live',
			agentSessionId: 'usage-agent-1',
			usageStats: {
				inputTokens: 10_000,
				outputTokens: 500,
				cacheReadInputTokens: 0,
				cacheCreationInputTokens: 0,
				totalCostUsd: 0.02,
				contextWindow: 200_000,
			},
		});
		const staleChromeSession = createMockSession({
			id: 'sess-usage-live',
			inputMode: 'ai',
			aiTabs: [tab1],
			activeTabId: tab1.id,
		});
		useSessionStore.setState({
			sessions: [staleChromeSession],
			activeSessionId: staleChromeSession.id,
		});

		const { container } = render(
			<GitStatusProvider sessions={[]} activeSessionId={staleChromeSession.id}>
				<MainPanelHeader
					activeSession={staleChromeSession}
					activeTab={tab1}
					theme={theme}
					gitInfo={null}
					isCurrentSessionAutoMode={false}
					isCurrentSessionStopping={false}
					currentSessionBatchState={null}
					isWorktreeChild={false}
					activeFileTabId={null}
					refreshGitStatus={vi.fn(async () => {})}
					handleViewGitDiff={vi.fn(async () => {})}
					getContextColor={() => theme.colors.accent}
					setAgentSessionsOpen={vi.fn()}
					setMemoryViewerOpen={vi.fn()}
					setActiveAgentSessionId={vi.fn()}
					hasCapability={() => true}
				/>
			</GitStatusProvider>
		);

		expect(container.querySelector('.header-cost-widget')?.textContent).toContain('$0.02');
		expect(container.querySelector('[data-testid="header-context-widget"]')?.textContent).toContain(
			'5%'
		);

		// Update usageStats in sessionStore without passing new props to MainPanelHeader
		act(() => {
			updateAiTab(staleChromeSession.id, tab1.id, (tab) => ({
				...tab,
				usageStats: {
					inputTokens: 100_000,
					outputTokens: 2000,
					cacheReadInputTokens: 0,
					cacheCreationInputTokens: 0,
					totalCostUsd: 0.45,
					contextWindow: 200_000,
				},
			}));
		});

		expect(container.querySelector('.header-cost-widget')?.textContent).toContain('$0.45');
		expect(container.querySelector('[data-testid="header-context-widget"]')?.textContent).toContain(
			'50%'
		);
	});

	it('reads live composer or fresh sessionStore draft on AITab Create Prompt Link click', () => {
		vi.useFakeTimers();
		try {
			useSettingsStore.setState((s) => ({
				encoreFeatures: { ...s.encoreFeatures, promptLinks: true },
			}));
			useModalStore.setState({ modals: new Map() });
			const staleTab1 = createMockAITab({
				id: 'tab-pl-1',
				agentSessionId: 'agent-pl-1',
				inputValue: 'stale prop draft 1',
				commandMode: 'off',
			});
			const staleTab2 = createMockAITab({
				id: 'tab-pl-2',
				agentSessionId: 'agent-pl-2',
				inputValue: 'stale prop draft 2',
				commandMode: 'off',
			});
			const liveSession = createMockSession({
				id: 'sess-pl',
				inputMode: 'ai',
				aiTabs: [
					{ ...staleTab1, inputValue: 'flushed store draft 1' },
					{ ...staleTab2, inputValue: 'fresh store draft 2' },
				],
				activeTabId: staleTab1.id,
			});
			useSessionStore.setState({ sessions: [liveSession], activeSessionId: liveSession.id });
			useComposerInputStore.getState().loadAiDraft(staleTab1.id, 'live composer draft', 'off');

			const { container, rerender } = render(
				<AITab
					tab={staleTab1}
					tabId={staleTab1.id}
					isActive={true}
					theme={theme}
					sessionId={liveSession.id}
					canClose={true}
					onSelect={vi.fn()}
					onClose={vi.fn()}
					onDragStart={vi.fn()}
					onDragOver={vi.fn()}
					onDragEnd={vi.fn()}
					onDrop={vi.fn()}
					isDragging={false}
					isDragOver={false}
					onRename={vi.fn()}
				/>
			);

			const tabEl = container.querySelector('[data-tab-id="tab-pl-1"]') as HTMLElement;
			fireEvent.mouseEnter(tabEl);
			act(() => {
				vi.advanceTimersByTime(600);
			});

			const createBtn1 = document.querySelector(
				'[data-testid="ai-tab-create-prompt-link"]'
			) as HTMLElement;
			expect(createBtn1).not.toBeNull();
			fireEvent.click(createBtn1);
			expect(useModalStore.getState().getData('promptLinks')).toMatchObject({
				agentId: liveSession.id,
				compose: true,
				prompt: 'live composer draft',
			});

			// Now test an inactive tab whose live draft lives in sessionStore (not composerInputStore).
			useModalStore.setState({ modals: new Map() });
			rerender(
				<AITab
					tab={staleTab2}
					tabId={staleTab2.id}
					isActive={false}
					theme={theme}
					sessionId={liveSession.id}
					canClose={true}
					onSelect={vi.fn()}
					onClose={vi.fn()}
					onDragStart={vi.fn()}
					onDragOver={vi.fn()}
					onDragEnd={vi.fn()}
					onDrop={vi.fn()}
					isDragging={false}
					isDragOver={false}
					onRename={vi.fn()}
				/>
			);

			const tabEl2 = container.querySelector('[data-tab-id="tab-pl-2"]') as HTMLElement;
			fireEvent.mouseEnter(tabEl2);
			act(() => {
				vi.advanceTimersByTime(600);
			});
			const createBtn2 = document.querySelector(
				'[data-testid="ai-tab-create-prompt-link"]'
			) as HTMLElement;
			expect(createBtn2).not.toBeNull();
			fireEvent.click(createBtn2);
			expect(useModalStore.getState().getData('promptLinks')).toMatchObject({
				agentId: liveSession.id,
				compose: true,
				prompt: 'fresh store draft 2',
			});
		} finally {
			useComposerInputStore.getState().loadAiDraft(null, '', 'off');
			vi.useRealTimers();
		}
	});

	it('updates OmpPowerStatusBar and OmpStudioHeaderIndicators live from sessionStore with session-level fallback', () => {
		useSettingsStore.setState((s) => ({
			studioUxEnabled: false,
			encoreFeatures: { ...s.encoreFeatures, ompWorkbench: true },
			ompWorkbenchSettings: { ...s.ompWorkbenchSettings, powerStatusBar: true },
		}));

		const tab1 = createMockAITab({
			id: 'tab-omp-live',
			usageStats: undefined,
		});
		const frozenSession = createMockSession({
			id: 'sess-omp-live',
			inputMode: 'ai',
			aiTabs: [tab1],
			activeTabId: tab1.id,
			usageStats: {
				inputTokens: 1000,
				outputTokens: 200,
				cacheReadInputTokens: 0,
				cacheCreationInputTokens: 0,
				totalCostUsd: 0.05,
				contextWindow: 100_000,
			},
			contextUsage: 1,
		});
		useSessionStore.setState({ sessions: [frozenSession], activeSessionId: frozenSession.id });

		const { container: powerContainer } = render(
			<OmpPowerStatusBar theme={theme} session={frozenSession} activeTab={tab1} />
		);
		const { container: studioContainer } = render(
			<OmpStudioHeaderIndicators theme={theme} session={frozenSession} activeTab={tab1} />
		);

		expect(powerContainer.textContent).toContain('$0.05');
		expect(studioContainer.textContent).toContain('$0.05');

		// Update session-level usageStats (fallback when tab.usageStats is undefined) while props stay frozen.
		act(() => {
			useSessionStore.setState((prev) => ({
				sessions: prev.sessions.map((s) =>
					s.id === frozenSession.id
						? {
								...s,
								usageStats: {
									inputTokens: 40_000,
									outputTokens: 1500,
									cacheReadInputTokens: 0,
									cacheCreationInputTokens: 0,
									totalCostUsd: 0.33,
									contextWindow: 100_000,
								},
								contextUsage: 40,
							}
						: s
				),
			}));
		});

		expect(powerContainer.textContent).toContain('$0.33');
		expect(powerContainer.textContent).toContain('40%');
		expect(studioContainer.textContent).toContain('$0.33');

		// Now populate tab-level usageStats (takes precedence over session-level fallback).
		act(() => {
			updateAiTab(frozenSession.id, tab1.id, (tab) => ({
				...tab,
				usageStats: {
					inputTokens: 60_000,
					outputTokens: 3000,
					cacheReadInputTokens: 0,
					cacheCreationInputTokens: 0,
					totalCostUsd: 0.77,
					contextWindow: 100_000,
				},
			}));
		});

		expect(powerContainer.textContent).toContain('$0.77');
		expect(powerContainer.textContent).toContain('60%');
		expect(studioContainer.textContent).toContain('$0.77');
	});

	it('matches buildThinkingItems for non-Studio phone busy dot (ignores idle orphaned tabs)', () => {
		const idleOrphan = createMockAITab({ id: 'orphan-idle', state: 'idle' });
		const busyOrphan = createMockAITab({ id: 'orphan-busy', state: 'busy' });
		const staleBusyTab = createMockAITab({ id: 'tab-stale-busy', state: 'busy' });

		const cases: Session[][] = [
			// Idle session with only an idle parked orphan -> false
			[createMockSession({ id: 's1', state: 'idle', orphanedThinkingTabs: [idleOrphan] })],
			// Idle session with a stale busy aiTab (session.state !== 'busy') -> false
			[createMockSession({ id: 's2', state: 'idle', aiTabs: [staleBusyTab] })],
			// Busy session in terminal mode with idle orphan -> false
			[
				createMockSession({
					id: 's3',
					state: 'busy',
					busySource: 'terminal',
					orphanedThinkingTabs: [idleOrphan],
				}),
			],
			// Busy session in AI mode -> true
			[createMockSession({ id: 's4', state: 'busy', busySource: 'ai' })],
			// Idle session with a busy orphan -> true
			[
				createMockSession({
					id: 's5',
					state: 'idle',
					orphanedThinkingTabs: [idleOrphan, busyOrphan],
				}),
			],
		];

		for (const sessions of cases) {
			expect(hasAnyThinkingSessionForPhone(sessions)).toBe(buildThinkingItems(sessions).length > 0);
		}
		// Unowned busy session is ignored when ownsSession returns false.
		expect(hasAnyThinkingSessionForPhone(cases[3], () => false)).toBe(false);
	});
});
