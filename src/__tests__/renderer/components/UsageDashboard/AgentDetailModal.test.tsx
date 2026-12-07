/**
 * Tests for AgentDetailModal's frame wiring.
 *
 * The per-agent detail view is a long, chart-heavy modal, so it has to be
 * drag-resizable and remember the size. `Modal` only enables resizing when a
 * caller passes an explicit `resizeKey` - a missing prop silently falls back to
 * the fixed-size path with no visible error - so that wiring gets its own test
 * rather than relying on the generic Modal suite.
 *
 * The stats content itself is covered by TabBreakdown's tests; here the IPC is
 * stubbed to the minimum the modal needs to mount.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor, fireEvent } from '@testing-library/react';
import React from 'react';
import { AgentDetailModal } from '../../../../renderer/components/UsageDashboard/AgentDetailModal';
import { LayerStackProvider } from '../../../../renderer/contexts/LayerStackContext';
import { useSettingsStore } from '../../../../renderer/stores/settingsStore';
import type { StatsAggregation } from '../../../../shared/stats-types';
import { createMockSession, createMockAITab } from '../../../helpers';
import { mockTheme } from '../../../helpers/mockTheme';
import { clearCachedResources } from '../../../../renderer/hooks/utils/useCachedResource';

vi.mock('lucide-react', () => ({
	X: () => <span data-testid="x-icon" />,
	ChevronLeft: () => <span data-testid="chevron-left" />,
	ChevronRight: () => <span data-testid="chevron-right" />,
	// The tab breakdown's sortable column headers draw a direction caret.
	ChevronDown: () => <span data-testid="chevron-down" />,
	ChevronUp: () => <span data-testid="chevron-up" />,
	LogIn: () => <span data-testid="log-in-icon" />,
	Settings: () => <span data-testid="settings-icon" />,
}));

const jumpToAgent = vi.fn(() => true);
const openAgentSettings = vi.fn();
vi.mock('../../../../renderer/services/agentNavigation', () => ({
	jumpToAgent: (...args: unknown[]) => jumpToAgent(...(args as [])),
	openAgentSettings: (...args: unknown[]) => openAgentSettings(...(args as [])),
}));

const notifyToast = vi.fn();
vi.mock('../../../../renderer/stores/notificationStore', async (importOriginal) => ({
	...(await importOriginal<typeof import('../../../../renderer/stores/notificationStore')>()),
	notifyToast: (...args: unknown[]) => notifyToast(...(args as [])),
}));

const TestWrapper = ({ children }: { children: React.ReactNode }) => (
	<LayerStackProvider>{children}</LayerStackProvider>
);

const buildData = (): StatsAggregation =>
	({
		bySessionByDay: { 'session-1': [{ date: '2026-08-19', count: 4, duration: 4000 }] },
		bySessionSource: {},
		bySessionLastQuery: {},
		byAgent: {},
		window: { startYmd: '2026-08-01', endYmd: '2026-08-30' },
	}) as unknown as StatsAggregation;

const session = createMockSession({
	id: 'session-1',
	name: 'Test Agent',
	aiTabs: [createMockAITab({ id: 'tab-a', name: 'Alpha' })],
});

const onClose = vi.fn();
const onCloseDashboard = vi.fn();

const renderModal = (overrides: { session?: typeof session; data?: StatsAggregation } = {}) =>
	render(
		<AgentDetailModal
			session={overrides.session ?? session}
			data={overrides.data ?? buildData()}
			timeRange="month"
			theme={mockTheme}
			allSessions={[session]}
			onClose={onClose}
			onCloseDashboard={onCloseDashboard}
		/>,
		{ wrapper: TestWrapper }
	);

beforeEach(() => {
	vi.clearAllMocks();
	// The fetches go through the module-level dashboard cache; start each test
	// from an empty one so a previous test's result cannot answer this one.
	clearCachedResources();
	jumpToAgent.mockReturnValue(true);
	useSettingsStore.setState({ modalSizes: {} });
	(window as unknown as Record<string, unknown>).maestro = {
		stats: {
			getStats: vi.fn().mockResolvedValue([]),
			getAutoRunSessions: vi.fn().mockResolvedValue([]),
			onStatsUpdate: vi.fn().mockReturnValue(() => {}),
		},
	};
});

describe('AgentDetailModal frame', () => {
	it('renders the agent name as the modal title', async () => {
		renderModal();
		await waitFor(() => expect(screen.getByText('Test Agent')).toBeInTheDocument());
	});

	it('is drag-resizable under a stable persistence key', async () => {
		renderModal();

		await waitFor(() =>
			expect(
				document.querySelector('[data-modal-resize-key="modal-usage-agent-detail"]')
			).toBeInTheDocument()
		);
		expect(screen.getByTestId('modal-resize-handle-se')).toBeInTheDocument();
	});

	it('restores a size the user previously dragged to', async () => {
		useSettingsStore.setState({
			modalSizes: { 'modal-usage-agent-detail': { width: 700, height: 520 } },
		});
		renderModal();

		await waitFor(() => {
			const card = document.querySelector('[data-modal-resize-key="modal-usage-agent-detail"]');
			expect(card).toHaveStyle({ width: '700px', height: '520px' });
		});
	});

	// A frame saved on a large display must not hang off the edge of a smaller
	// one. The jsdom viewport is 1024x768, so a remembered 4000px width comes
	// back clamped to the shared 90%-of-viewport ceiling.
	it('clamps a remembered size that no longer fits the viewport', async () => {
		useSettingsStore.setState({
			modalSizes: { 'modal-usage-agent-detail': { width: 4000, height: 3000 } },
		});
		renderModal();

		await waitFor(() => {
			const card = document.querySelector('[data-modal-resize-key="modal-usage-agent-detail"]');
			expect(card).toHaveStyle({ width: '921px', height: '691px' });
		});
	});

	// A size saved under a different modal's key must not leak in - the key is
	// what keeps every resizable modal's remembered frame independent.
	it('ignores a size stored under another modal key', async () => {
		useSettingsStore.setState({
			modalSizes: { 'modal-branch-switcher': { width: 300, height: 300 } },
		});
		renderModal();

		await waitFor(() => {
			const card = document.querySelector('[data-modal-resize-key="modal-usage-agent-detail"]');
			expect(card).not.toHaveStyle({ width: '300px' });
		});
	});

	it('renders the per-tab breakdown once the query events resolve', async () => {
		renderModal();
		await waitFor(() => expect(screen.getByTestId('tab-breakdown')).toBeInTheDocument());
	});

	it('puts the fixed summaries above the open-ended tab list', async () => {
		// A worktree child so the Worktree section actually renders; without one
		// the section is absent and the ordering assertion would pass vacuously.
		const child = createMockSession({ id: 'session-2', parentSessionId: 'session-1' });
		render(
			<AgentDetailModal
				session={session}
				data={buildData()}
				timeRange="month"
				theme={mockTheme}
				allSessions={[session, child]}
				onClose={vi.fn()}
			/>,
			{ wrapper: TestWrapper }
		);
		await waitFor(() => expect(screen.getByTestId('tab-breakdown')).toBeInTheDocument());

		// The tab list paginates and carries its own filter and sort controls, so
		// it goes last: above it, the Auto Run and Worktree summaries are a fixed
		// height and stay reachable without scrolling past a hundred rows.
		const headings = screen.getAllByRole('heading', { level: 3 }).map((h) => h.textContent);
		expect(headings).toContain('Worktree');
		expect(headings.indexOf('Auto Run')).toBeLessThan(headings.indexOf('Tabs'));
		expect(headings.indexOf('Worktree')).toBeLessThan(headings.indexOf('Tabs'));
	});
});

// The two header actions deliberately differ. A jump has nowhere to land while
// the full-window dashboard is up, so it dismisses it. Agent Settings stacks on
// top instead, so Escape returns the user to the stats they were reading.
describe('AgentDetailModal header actions', () => {
	it('jumps to the agent and closes the dashboard', async () => {
		renderModal();
		await waitFor(() => expect(screen.getByTestId('agent-detail-jump')).toBeInTheDocument());

		fireEvent.click(screen.getByTestId('agent-detail-jump'));

		expect(jumpToAgent).toHaveBeenCalledWith('session-1');
		expect(onClose).toHaveBeenCalled();
		expect(onCloseDashboard).toHaveBeenCalled();
	});

	it('keeps the dashboard open and warns when the agent is gone', async () => {
		jumpToAgent.mockReturnValue(false);
		renderModal();
		await waitFor(() => expect(screen.getByTestId('agent-detail-jump')).toBeInTheDocument());

		fireEvent.click(screen.getByTestId('agent-detail-jump'));

		expect(notifyToast).toHaveBeenCalledWith(expect.objectContaining({ title: 'Agent not found' }));
		expect(onClose).not.toHaveBeenCalled();
		expect(onCloseDashboard).not.toHaveBeenCalled();
	});

	it('stacks the Edit Agent modal over the dashboard instead of closing it', async () => {
		renderModal();
		await waitFor(() => expect(screen.getByTestId('agent-detail-settings')).toBeInTheDocument());

		fireEvent.click(screen.getByTestId('agent-detail-settings'));

		expect(openAgentSettings).toHaveBeenCalledWith(session);
		// Neither this modal nor the dashboard closes: Edit Agent outranks both in
		// the layer stack, so Escape dismisses it and uncovers the stats again.
		expect(onClose).not.toHaveBeenCalled();
		expect(onCloseDashboard).not.toHaveBeenCalled();
	});
});

// Every figure in the modal covers the dashboard's selected range. The agent's
// running lifetime total used to sit in the KPI row, so a whole history read as
// the range's spend beside a 30-day query count.
describe('AgentDetailModal tokens and cost', () => {
	const withTokens = (pricedQueries: number): StatsAggregation =>
		({
			...buildData(),
			bySessionTokens: {
				'session-1': {
					inputTokens: 100,
					outputTokens: 200,
					cacheReadTokens: 1_000,
					cacheCreationTokens: 0,
					costUsd: 12.5,
					pricedQueries,
				},
			},
		}) as unknown as StatsAggregation;

	const lifetimeSession = createMockSession({
		id: 'session-1',
		name: 'Test Agent',
		createdAt: new Date('2025-12-17T12:00:00').getTime(),
		aiTabs: [createMockAITab({ id: 'tab-a', name: 'Alpha' })],
		usageStats: {
			inputTokens: 1,
			outputTokens: 1,
			cacheReadInputTokens: 1,
			cacheCreationInputTokens: 0,
			totalCostUsd: 17_040,
			contextWindow: 0,
		},
	});

	it("fetches the query events for the dashboard's range, not all time", async () => {
		renderModal();
		await waitFor(() =>
			expect(window.maestro.stats.getStats).toHaveBeenCalledWith('month', {
				sessionId: 'session-1',
			})
		);
	});

	it('shows the range cost in the KPI row and the lifetime total on its own line', async () => {
		renderModal({ session: lifetimeSession, data: withTokens(4) });

		expect(screen.getByTestId('agent-detail-range-cost')).toHaveTextContent('$12.50');
		const lifetime = screen.getByTestId('agent-detail-lifetime-usage');
		expect(lifetime).toHaveTextContent(/Lifetime since/);
		expect(lifetime).toHaveTextContent('$17,040.00');
		// Every query in the range is priced, so no coverage caveat.
		expect(screen.queryByRole('note')).not.toBeInTheDocument();
	});

	it('says how much of the range the cost covers when older rows carry no usage', async () => {
		renderModal({ session: lifetimeSession, data: withTokens(1) });

		expect(screen.getByRole('note')).toHaveTextContent('Covers 1 of 4 queries');
	});

	it('estimates and marks the range cost when the provider reported none', async () => {
		const data = {
			...buildData(),
			bySessionTokens: {
				'session-1': {
					inputTokens: 1_000_000,
					outputTokens: 0,
					cacheReadTokens: 900_000,
					cacheCreationTokens: 0,
					costUsd: 0,
					pricedQueries: 4,
					agentType: 'codex',
				},
			},
		} as unknown as StatsAggregation;

		renderModal({ session: lifetimeSession, data });

		// Codex, model unknown: its default model (gpt-6.2-sol), cache inside input.
		// 100K uncached at $2/M + 900K cached at $0.10/M = $0.29.
		const cost = screen.getByTestId('agent-detail-range-cost');
		expect(cost).toHaveTextContent('Est. Cost');
		expect(cost).toHaveTextContent('~$0.29');
	});

	it('estimates an unknown charge (null) from the tokens instead of showing Unknown', async () => {
		const data = {
			...buildData(),
			bySessionTokens: {
				'session-1': {
					inputTokens: 1_000_000,
					outputTokens: 0,
					cacheReadTokens: 900_000,
					cacheCreationTokens: 0,
					costUsd: null,
					pricedQueries: 4,
					agentType: 'codex',
				},
			},
		} as unknown as StatsAggregation;

		renderModal({ session: lifetimeSession, data });

		const cost = screen.getByTestId('agent-detail-range-cost');
		// Same tokens as above: the null charge prices exactly like a reported 0.
		expect(cost).toHaveTextContent('Est. Cost');
		expect(cost).toHaveTextContent('~$0.29');
	});

	it('shows Unknown when no charge was reported and the tokens price to nothing', async () => {
		const data = {
			...buildData(),
			bySessionTokens: {
				'session-1': {
					inputTokens: 0,
					outputTokens: 0,
					cacheReadTokens: 0,
					cacheCreationTokens: 0,
					costUsd: null,
					pricedQueries: 1,
					agentType: 'grok',
				},
			},
		} as unknown as StatsAggregation;

		renderModal({ session: lifetimeSession, data });

		const cost = screen.getByTestId('agent-detail-range-cost');
		expect(cost).toHaveTextContent('Cost');
		expect(cost).toHaveTextContent('Unknown');
	});

	it('omits the range KPIs when no query in the range reported usage', async () => {
		renderModal({ session: lifetimeSession });

		expect(screen.queryByTestId('agent-detail-range-cost')).not.toBeInTheDocument();
		expect(screen.getByRole('note')).toHaveTextContent(/No token usage recorded yet/);
		expect(screen.getByTestId('agent-detail-lifetime-usage')).toBeInTheDocument();
	});
});

describe('AgentDetailModal range scoping', () => {
	it('fetches Auto Runs for the selected range and counts only this agent', async () => {
		(window.maestro.stats.getAutoRunSessions as ReturnType<typeof vi.fn>).mockResolvedValue([
			{ id: 'r1', sessionId: 'session-1', startTime: 1, duration: 60_000, tasksCompleted: 2 },
			{ id: 'r2', sessionId: 'session-1', startTime: 2, duration: 30_000, tasksCompleted: 1 },
			{ id: 'r3', sessionId: 'someone-else', startTime: 3, duration: 10_000 },
		]);
		renderModal();

		await waitFor(() =>
			expect(screen.getByTestId('agent-detail-autorun-runs')).toHaveTextContent('2')
		);
		expect(window.maestro.stats.getAutoRunSessions).toHaveBeenCalledWith('month');
		expect(screen.getByText('Runs')).toBeInTheDocument();
		expect(screen.queryByText('Sessions')).not.toBeInTheDocument();
	});

	it('says so when the agent ran no Auto Run in the range', async () => {
		renderModal();
		await waitFor(() =>
			expect(screen.getByTestId('agent-detail-autorun-empty')).toHaveTextContent(
				'No Auto Runs for this agent in this range.'
			)
		);
	});

	it('reads Last active from the exact last-query time, not a day bucket', async () => {
		const lastQueryAt = Date.now() - 3 * 60 * 60 * 1000;
		renderModal({
			data: {
				...buildData(),
				bySessionLastQuery: { 'session-1': lastQueryAt },
			} as unknown as StatsAggregation,
		});

		expect(screen.getByTestId('agent-detail-last-active')).toHaveTextContent('Last active 3h ago');
	});

	it('omits Last active when the agent ran nothing in the range', async () => {
		renderModal();
		expect(screen.queryByTestId('agent-detail-last-active')).not.toBeInTheDocument();
	});

	it('shows a failed events fetch as an error, not as no data', async () => {
		(window.maestro.stats.getStats as ReturnType<typeof vi.fn>).mockRejectedValue(
			new Error('db locked')
		);
		renderModal();

		await waitFor(() =>
			expect(screen.getByTestId('agent-detail-distribution-error')).toHaveTextContent('db locked')
		);
	});

	it('labels time figures with one word', async () => {
		renderModal();
		expect(screen.getByText('Total time')).toBeInTheDocument();
		expect(screen.getByText('Avg time per query')).toBeInTheDocument();
		expect(screen.queryByText('Total duration')).not.toBeInTheDocument();
	});
});
