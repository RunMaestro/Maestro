/**
 * Tests for the token speed surfaces: the shared avg/peak cards (Overview and
 * Tokens tab), the Overview row that fetches its own range, and the Tokens tab
 * section with its metric toggle and sortable tables.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { THEMES } from '../../../../shared/themes';
import {
	emptyTokenSpeedSummary,
	type TokenSpeedGroup,
	type TokenSpeedStats,
	type TokenSpeedSummary,
} from '../../../../shared/tokenSpeed';
import type { TokenUsageAggregate } from '../../../../shared/tokenUsage';

const storage = new Map<string, string>();
vi.mock('../../../../renderer/utils/safeLocalStorage', () => ({
	safeStorageGet: (key: string) => (storage.has(key) ? storage.get(key)! : null),
	safeStorageSet: (key: string, value: string) => {
		storage.set(key, value);
	},
}));

import {
	OVERVIEW_TOKEN_SPEED_KEY,
	OverviewTokenSpeed,
	TokenSpeedCards,
} from '../../../../renderer/components/UsageDashboard/TokenSpeedCards';
import {
	formatTokenSlice,
	TokenSpeedStats as TokenSpeedSection,
	TokenSpeedTables,
} from '../../../../renderer/components/UsageDashboard/TokenSpeedStats';
import { clearCachedResources } from '../../../../renderer/hooks/utils/useCachedResource';

const theme = THEMES['dracula'];
const HOUR = new Date(2026, 9, 15, 14, 0).getTime();

function stats(over: Partial<TokenSpeedStats> = {}): TokenSpeedStats {
	return {
		calls: 10,
		inputTokens: 100_000,
		outputTokens: 1_000,
		durationMs: 10_000,
		avgInputTps: 10_000,
		avgOutputTps: 100,
		avgTotalTps: 10_100,
		peakInputTps: 40_000,
		peakOutputTps: 250,
		peakTotalTps: 40_250,
		...over,
	};
}

function group(key: string, over: Partial<TokenSpeedStats> = {}): TokenSpeedGroup {
	return { key, label: key, ...stats(over) };
}

function summary(over: Partial<TokenSpeedSummary> = {}): TokenSpeedSummary {
	return {
		...emptyTokenSpeedSummary(),
		overall: stats({ peakOutputAtMs: HOUR, peakOutputModel: 'claude-opus-5-5' }),
		byAgent: [group('Claude Code', { avgOutputTps: 120 }), group('Codex', { avgOutputTps: 50 })],
		byModel: [
			group('claude-opus-5-5', { avgOutputTps: 118 }),
			group('gpt-6.1', { avgOutputTps: 49 }),
		],
		byHourOfDay: Array.from({ length: 24 }, (_, h) =>
			h === 3 ? stats({ avgOutputTps: 140 }) : h === 9 ? stats({ avgOutputTps: 80 }) : stats()
		),
		granularity: 'day',
		timeline: [
			{ startMs: HOUR, ...stats() },
			{ startMs: HOUR + 86_400_000, ...stats({ avgOutputTps: 110 }) },
		],
		busiestHour: { startMs: HOUR, inputTps: 30_000, outputTps: 400, totalTps: 30_400 },
		measuredAgents: ['claude-code', 'codex'],
		...over,
	};
}

beforeEach(() => {
	storage.clear();
});

describe('TokenSpeedCards', () => {
	it('shows average and peak input, output, and total rates', async () => {
		render(<TokenSpeedCards speed={summary()} theme={theme} />);

		const cards = screen.getByTestId('token-speed-cards');
		// One card per measure, each pairing its average with its peak.
		const tiles = within(cards).getAllByTestId('metric-card');
		expect(tiles.map((t) => t.getAttribute('aria-label')?.split(':')[0])).toEqual([
			'Output tok/s',
			'Input tok/s',
			'Total tok/s',
		]);
		for (const tile of tiles) {
			expect(within(tile).getByTestId('metric-card-split')).toBeInTheDocument();
			expect(within(tile).getByText('Avg')).toBeInTheDocument();
			expect(within(tile).getByText('Peak')).toBeInTheDocument();
		}
		// The unit is on the label, so each figure is a bare number.
		expect(within(cards).getAllByTestId('metric-card-unit')).toHaveLength(3);
		expect(within(cards).queryByText(/\d tok\/s$/)).not.toBeInTheDocument();
		// The figures count up from 0 (AnimatedNumber), so wait for them to land.
		expect(await within(cards).findByText('100')).toBeInTheDocument();
		expect(await within(cards).findByText('10.0K')).toBeInTheDocument();
		expect(await within(cards).findByText('250')).toBeInTheDocument();
		// Where the output peak happened, and on what.
		expect(within(cards).getByText(/peak on claude-opus-5-5 · Oct 15, 2 PM/)).toBeInTheDocument();
		// The fleet figure is labeled as its own measure, not as a per-model peak.
		expect(
			within(cards).getByText(/all agents' busiest clock hour: 30.4K tok\/s/)
		).toBeInTheDocument();
	});

	it('explains an empty range instead of showing zero rates', () => {
		render(
			<TokenSpeedCards
				speed={{ ...emptyTokenSpeedSummary(), measurableAgents: ['claude-code', 'codex', 'pi'] }}
				theme={theme}
			/>
		);
		expect(screen.getByTestId('token-speed-empty')).toHaveTextContent('No timed API calls');
		// The providers come from the capability list main sends, not hard-coded copy.
		expect(screen.getByTestId('token-speed-empty')).toHaveTextContent('Claude Code, Codex and Pi');
		expect(screen.queryByTestId('token-speed-cards')).not.toBeInTheDocument();
	});

	it('names the providers it measured', () => {
		render(<TokenSpeedCards speed={summary({ measuredAgents: ['claude-code'] })} theme={theme} />);
		expect(screen.getByText(/10 calls measured \(Claude Code\)/)).toBeInTheDocument();
	});
});

describe('OverviewTokenSpeed', () => {
	beforeEach(() => {
		storage.clear();
		clearCachedResources();
	});

	it('does not read transcripts until the user asks, then remembers the choice', async () => {
		const getTokenUsage = vi.fn().mockResolvedValue({ speed: summary() } as TokenUsageAggregate);
		(window as unknown as { maestro: unknown }).maestro = { stats: { getTokenUsage } };

		render(<OverviewTokenSpeed timeRange="week" theme={theme} />);

		expect(getTokenUsage).not.toHaveBeenCalled();
		fireEvent.click(screen.getByTestId('overview-token-speed-load'));

		expect(await screen.findByTestId('token-speed-cards')).toBeInTheDocument();
		expect(getTokenUsage).toHaveBeenCalledWith(
			expect.objectContaining({ sinceMs: expect.any(Number) }),
			false
		);
		expect(storage.get(OVERVIEW_TOKEN_SPEED_KEY)).toBe('true');
	});

	it('fetches on mount once the user has opted in', async () => {
		storage.set(OVERVIEW_TOKEN_SPEED_KEY, 'true');
		const getTokenUsage = vi.fn().mockResolvedValue({ speed: summary() } as TokenUsageAggregate);
		(window as unknown as { maestro: unknown }).maestro = { stats: { getTokenUsage } };

		render(<OverviewTokenSpeed timeRange="week" theme={theme} />);

		expect(await screen.findByTestId('token-speed-cards')).toBeInTheDocument();
		expect(screen.getByText('Tokens per Second')).toBeInTheDocument();
	});

	it('reports a failed read when there is nothing to show', async () => {
		storage.set(OVERVIEW_TOKEN_SPEED_KEY, 'true');
		const getTokenUsage = vi.fn().mockRejectedValue(new Error('no transcripts'));
		(window as unknown as { maestro: unknown }).maestro = { stats: { getTokenUsage } };

		render(<OverviewTokenSpeed timeRange="day" theme={theme} />);

		expect(await screen.findByTestId('overview-token-speed-error')).toHaveTextContent(
			'no transcripts'
		);
	});
});

describe('formatTokenSlice', () => {
	it('names a week by its span so a weekly bar is not read as one day', () => {
		expect(formatTokenSlice(new Date(2026, 10, 9).getTime(), 'week')).toBe('Nov 9-15');
		expect(formatTokenSlice(new Date(2026, 9, 26).getTime(), 'week')).toBe('Oct 26 - Nov 1');
	});

	it('names days, hours and months by themselves', () => {
		expect(formatTokenSlice(new Date(2026, 10, 9).getTime(), 'day')).toBe('Nov 9');
		expect(formatTokenSlice(new Date(2026, 10, 1).getTime(), 'month')).toBe('Nov 2026');
		expect(formatTokenSlice(new Date(2026, 10, 9, 14).getTime(), 'hour')).toBe('Mon 2 PM');
	});
});

describe('TokenSpeedStats section', () => {
	it('draws the charts and leaves the tables to TokenSpeedTables', () => {
		render(<TokenSpeedSection speed={summary()} theme={theme} />);

		expect(screen.getByTestId('token-speed-timeline')).toBeInTheDocument();
		expect(screen.getByTestId('token-speed-by-agent-chart')).toBeInTheDocument();
		expect(screen.getByTestId('token-speed-by-model-chart')).toBeInTheDocument();
		expect(screen.queryByTestId('token-speed-by-agent-row')).not.toBeInTheDocument();
		expect(screen.queryByTestId('token-speed-by-model-row')).not.toBeInTheDocument();
	});

	it('names the fastest and slowest hour of day', () => {
		render(<TokenSpeedSection speed={summary()} theme={theme} />);
		expect(screen.getByTestId('token-speed-by-hour')).toHaveTextContent(
			'Fastest 3 AM (140), slowest 9 AM (80.0)'
		);
	});

	it('switches every chart to the chosen metric and remembers the choice', () => {
		render(<TokenSpeedSection speed={summary()} theme={theme} />);
		expect(screen.getByText('Output tokens per second over time')).toBeInTheDocument();

		fireEvent.click(screen.getByTestId('token-speed-metric-input'));

		expect(screen.getByText('Input tokens per second over time')).toBeInTheDocument();
		expect(screen.getByText('Input speed by provider')).toBeInTheDocument();
		expect(storage.get('usageDashboard.tokens.speedMetric')).toBe('input');
	});

	it('keeps only the cards when nothing was measured', () => {
		render(<TokenSpeedSection speed={emptyTokenSpeedSummary()} theme={theme} />);
		expect(screen.getByTestId('token-speed-empty')).toBeInTheDocument();
		expect(screen.queryByTestId('token-speed-timeline')).not.toBeInTheDocument();
	});
});

describe('TokenSpeedTables', () => {
	it('lists every provider and model under a heading that names the metric', () => {
		render(<TokenSpeedTables speed={summary()} theme={theme} />);
		expect(screen.getByRole('table', { name: 'Token Speed by Provider' })).toBeInTheDocument();
		expect(screen.getByRole('table', { name: 'Token Speed by Model' })).toBeInTheDocument();
		expect(screen.getAllByTestId('token-speed-by-agent-row')).toHaveLength(2);
		expect(screen.getAllByTestId('token-speed-by-model-row')).toHaveLength(2);
	});

	it('describes the peak columns as model-hours, which is what they measure', () => {
		render(<TokenSpeedTables speed={summary()} theme={theme} />);
		const header = screen.getByTestId('token-speed-by-agent-sort-peakOutputTps');
		expect(within(header).getByRole('button').getAttribute('title')).toContain(
			'Fastest model-hour'
		);
	});

	it('sorts a table by the clicked column', () => {
		render(<TokenSpeedTables speed={summary()} theme={theme} />);
		const rows = () =>
			screen.getAllByTestId('token-speed-by-model-row').map((r) => r.firstChild?.textContent);

		// Fastest average output first by default.
		expect(rows()).toEqual(['claude-opus-5-5', 'gpt-6.1']);

		const sortByName = () =>
			act(() => {
				fireEvent.click(
					within(screen.getByTestId('token-speed-by-model-sort-label')).getByRole('button')
				);
			});

		// A text column starts A-Z.
		sortByName();
		expect(rows()).toEqual(['claude-opus-5-5', 'gpt-6.1']);

		sortByName();
		expect(rows()).toEqual(['gpt-6.1', 'claude-opus-5-5']);
	});

	it('renders nothing when no call was measured', () => {
		render(<TokenSpeedTables speed={emptyTokenSpeedSummary()} theme={theme} />);
		expect(screen.queryByTestId('token-speed-tables')).not.toBeInTheDocument();
	});
});
