/**
 * About Maestro's ticket keeps every state the old Global Statistics card
 * had: loading, still counting, a partial or unknown cost, no sessions,
 * hands-on time, and a stub that still reads finished with no first-use date.
 */

import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { AboutStatsTicket } from '../../../../renderer/components/About/AboutStatsTicket';
import type { GlobalAgentStats } from '../../../../shared/types';

function stats(overrides: Partial<GlobalAgentStats> = {}): GlobalAgentStats {
	return {
		totalSessions: 9,
		totalMessages: 3600,
		totalInputTokens: 17_300_000,
		totalOutputTokens: 2_300_000,
		totalCacheReadTokens: 0,
		totalCacheCreationTokens: 0,
		totalCostUsd: 658.72,
		hasCostData: true,
		totalSizeBytes: 0,
		isComplete: true,
		byProvider: {},
		...overrides,
	};
}

function renderTicket(
	globalStats: GlobalAgentStats | null,
	{ loading = false, isComplete = true, handsOnTimeMs = 0 } = {}
) {
	return render(
		<AboutStatsTicket
			globalStats={globalStats}
			loading={loading}
			isComplete={isComplete}
			handsOnTimeMs={handsOnTimeMs}
		/>
	);
}

describe('AboutStatsTicket', () => {
	it('shows a loading line before the first answer', () => {
		renderTicket(null, { loading: true, isComplete: false });

		expect(screen.getByText('Loading stats...')).toBeInTheDocument();
		expect(screen.queryByTestId('about-total-cost')).toBeNull();
	});

	it('says so when there are no sessions', () => {
		renderTicket(null);

		expect(screen.getByText('No sessions found')).toBeInTheDocument();
	});

	it('prints the total cost as complete, pulsing while it still counts', () => {
		renderTicket(stats(), { isComplete: false });

		const cost = screen.getByTestId('about-total-cost');
		expect(cost).toHaveAttribute('data-cost-coverage', 'complete');
		expect(cost).toHaveTextContent('$658.72');
		expect(cost.className).toContain('animate-pulse');
	});

	it('shortens a cost of $100K or more and keeps the exact figure in the tooltip', () => {
		renderTicket(stats({ totalCostUsd: 335_612.4 }));

		const cost = screen.getByTestId('about-total-cost');
		expect(cost).toHaveTextContent('$335.6K');
		expect(cost).toHaveAttribute('title', '$335,612.40');
	});

	it('labels a partial cost as a floor', () => {
		renderTicket(stats({ costCoverage: 'partial' }));

		const cost = screen.getByTestId('about-total-cost');
		expect(cost).toHaveAttribute('data-cost-coverage', 'partial');
		expect(cost).toHaveTextContent('(partial)');
		expect(cost).toHaveAttribute(
			'title',
			'At least $658.72: some sessions reported a partial or no cost'
		);
		expect(cost.className).not.toContain('animate-pulse');
	});

	it('reads Unknown, never $0.00, when no session reported a cost', () => {
		renderTicket(stats({ hasCostData: false, totalCostUsd: 0, costCoverage: 'unknown' }));

		const cost = screen.getByTestId('about-total-cost');
		expect(cost).toHaveAttribute('data-cost-coverage', 'unknown');
		expect(cost).toHaveTextContent('Unknown');
	});

	it('adds cache and hands-on rows only when they hold something', () => {
		const { rerender } = renderTicket(stats());
		expect(screen.queryByText('Cache Read')).toBeNull();
		expect(screen.queryByText('Hands-on Time')).toBeNull();

		rerender(
			<AboutStatsTicket
				globalStats={stats({ totalCacheReadTokens: 1_000_000_000 })}
				loading={false}
				isComplete
				handsOnTimeMs={90 * 60 * 1000}
			/>
		);
		expect(screen.getByText('Cache Read')).toBeInTheDocument();
		expect(screen.getByText('Cache Creation')).toBeInTheDocument();
		expect(screen.getByText('Hands-on Time')).toBeInTheDocument();
	});

	it('puts the first-use date on the stub', () => {
		renderTicket(stats({ firstUsedMs: new Date(2025, 2, 7, 12).getTime() }));

		expect(screen.getByText('Using Maestro since')).toBeInTheDocument();
		expect(screen.getByTestId('about-first-used')).toHaveTextContent('2025-03-07');
	});

	it('keeps the stub printed with the house name when the first-use date is unknown', () => {
		renderTicket(stats());

		expect(screen.queryByTestId('about-first-used')).toBeNull();
		expect(screen.getByText('Admit One')).toBeInTheDocument();
		expect(screen.getByText('MAESTRO')).toBeInTheDocument();
	});
});
