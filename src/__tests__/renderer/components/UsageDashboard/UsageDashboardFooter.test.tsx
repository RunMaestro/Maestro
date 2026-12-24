/**
 * Tests for the Usage Dashboard footer and its summary publish/consume wiring.
 *
 * Verifies:
 * - The three footer slots still render (range label, db size, Esc hint)
 * - A panel-published summary beats the modal's fallback for the same tab
 * - Summaries are keyed by tab, so an outgoing panel's unmount cleanup cannot
 *   erase the summary the incoming tab just published
 * - A panel that unmounts (tab switch, dashboard close) leaves nothing behind
 */

import React from 'react';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import { UsageDashboardFooter } from '../../../../renderer/components/UsageDashboard/UsageDashboardFooter';
import {
	useFooterSummaryStore,
	usePublishFooterSummary,
	type FooterSummaryTone,
} from '../../../../renderer/components/UsageDashboard/useFooterSummary';
import type { FooterSummaryTab } from '../../../../renderer/components/UsageDashboard/footerSummary';
import { THEMES } from '../../../../shared/themes';

const theme = THEMES['dracula'];

function Publisher({
	tab,
	summary,
	tone,
}: {
	tab: FooterSummaryTab;
	summary: string | null;
	tone?: FooterSummaryTone;
}) {
	usePublishFooterSummary(tab, summary, tone);
	return null;
}

function Footer({
	viewMode = 'agents',
	fallbackSummary = null,
	databaseSizeLabel = null,
}: {
	viewMode?: FooterSummaryTab;
	fallbackSummary?: string | null;
	databaseSizeLabel?: string | null;
}) {
	return (
		<UsageDashboardFooter
			theme={theme}
			viewMode={viewMode}
			rangeLabel="Showing Last 30 Days"
			fallbackSummary={fallbackSummary}
			databaseSizeLabel={databaseSizeLabel}
		/>
	);
}

// The store is module-level (per renderer process), so a summary left behind by
// one test would leak into the next.
beforeEach(() => {
	useFooterSummaryStore.setState({ summaries: {} });
});

describe('UsageDashboardFooter', () => {
	it('renders the range label, database size, and escape hint', () => {
		render(<Footer databaseSizeLabel="8.6 MB" />);

		expect(screen.getByText('Showing Last 30 Days')).toBeInTheDocument();
		expect(screen.getByTestId('database-size-indicator')).toHaveTextContent('8.6 MB');
		expect(screen.getByText('Press Esc to close')).toBeInTheDocument();
	});

	it('omits the database chip when the size is unknown', () => {
		render(<Footer databaseSizeLabel={null} />);

		expect(screen.queryByTestId('database-size-indicator')).not.toBeInTheDocument();
	});

	it('renders no center slot when the tab has nothing to say', () => {
		// A row of zeroes is worse than an empty slot.
		render(<Footer fallbackSummary={null} />);

		expect(screen.queryByTestId('usage-dashboard-footer-summary')).not.toBeInTheDocument();
	});

	it('shows the modal fallback when no panel has published', () => {
		render(<Footer viewMode="overview" fallbackSummary="2.1K queries · 84 agents" />);

		expect(screen.getByTestId('usage-dashboard-footer-summary')).toHaveTextContent(
			'2.1K queries · 84 agents'
		);
	});

	it('prefers a panel-published summary over the modal fallback', () => {
		// The panel owns the filter state; the modal cannot see it.
		render(
			<>
				<Publisher tab="agents" summary="24 of 84 agents" />
				<Footer viewMode="agents" fallbackSummary="84 agents" />
			</>
		);

		expect(screen.getByTestId('usage-dashboard-footer-summary')).toHaveTextContent(
			'24 of 84 agents'
		);
	});

	it('falls through to the fallback when the panel publishes null', () => {
		render(
			<>
				<Publisher tab="agents" summary={null} />
				<Footer viewMode="agents" fallbackSummary="84 agents" />
			</>
		);

		expect(screen.getByTestId('usage-dashboard-footer-summary')).toHaveTextContent('84 agents');
	});

	it('ignores a summary published for a different tab', () => {
		render(
			<>
				<Publisher tab="cue" summary="126 runs · 8 failed" />
				<Footer viewMode="agents" fallbackSummary="84 agents" />
			</>
		);

		expect(screen.getByTestId('usage-dashboard-footer-summary')).toHaveTextContent('84 agents');
	});

	it('draws a warning in the warning color, and drops it when the tone changes back', () => {
		const line = (tone?: FooterSummaryTone) => (
			<>
				<Publisher tab="cue" summary="Cue stats start Dec 10, 2026" tone={tone} />
				<Footer viewMode="cue" />
			</>
		);
		const { rerender } = render(line('warning'));
		const warning = { color: theme.colors.warning };
		expect(screen.getByTestId('usage-dashboard-footer-summary')).toHaveStyle(warning);

		rerender(line());
		expect(screen.getByTestId('usage-dashboard-footer-summary')).not.toHaveStyle(warning);
	});

	it('survives the mount-before-unmount order of a tab switch', () => {
		// React mounts the incoming panel before unmounting the outgoing one. A
		// single "latest publisher wins" slot would let the outgoing panel's
		// cleanup erase the summary the new tab just wrote; keying by tab means
		// a panel can only ever clear its own entry.
		const { rerender } = render(
			<>
				<Publisher tab="cue" summary="126 runs · 8 failed" />
				<Footer viewMode="cue" />
			</>
		);

		expect(screen.getByTestId('usage-dashboard-footer-summary')).toHaveTextContent('126 runs');

		rerender(
			<>
				<Publisher tab="shortcuts" summary="1.2K presses · Virtuoso" />
				<Footer viewMode="shortcuts" />
			</>
		);

		expect(screen.getByTestId('usage-dashboard-footer-summary')).toHaveTextContent(
			'1.2K presses · Virtuoso'
		);
	});

	it('clears a summary when its publisher unmounts', () => {
		const { rerender } = render(
			<>
				<Publisher tab="agents" summary="24 of 84 agents" />
				<Footer viewMode="agents" fallbackSummary="84 agents" />
			</>
		);

		expect(screen.getByTestId('usage-dashboard-footer-summary')).toHaveTextContent(
			'24 of 84 agents'
		);

		rerender(<Footer viewMode="agents" fallbackSummary="84 agents" />);

		expect(screen.getByTestId('usage-dashboard-footer-summary')).toHaveTextContent('84 agents');
		// Closing the dashboard must not leave the next open showing stale counts.
		expect(useFooterSummaryStore.getState().summaries.agents).toBeUndefined();
	});

	it('publishes from a panel rendered standalone without throwing', () => {
		// Panels are unit-tested outside the dashboard; publishing must be safe there.
		expect(() => render(<Publisher tab="agents" summary="24 of 84 agents" />)).not.toThrow();
		expect(useFooterSummaryStore.getState().summaries.agents?.text).toBe('24 of 84 agents');
	});
});

// Phone: three equal grid columns need ~110px each on a 390px screen, which
// truncated the range label to "S..", the summary to a few words, and spent a
// third of the row on an Esc hint the phone stylesheet already hides.
vi.mock('../../../../renderer/hooks/ui/useViewportBreakpoint', async (importOriginal) => ({
	...(await importOriginal<typeof import('../../../../renderer/hooks/ui/useViewportBreakpoint')>()),
	usePhoneLayout: vi.fn(() => false),
}));
import { usePhoneLayout } from '../../../../renderer/hooks/ui/useViewportBreakpoint';

describe('UsageDashboardFooter on a phone', () => {
	afterEach(() => {
		vi.mocked(usePhoneLayout).mockReturnValue(false);
	});

	it('gives the summary the row and drops the Esc hint', () => {
		vi.mocked(usePhoneLayout).mockReturnValue(true);
		render(<Footer fallbackSummary="3.8K queries · 108 agents" databaseSizeLabel="10.0 MB" />);

		expect(screen.getByTestId('usage-dashboard-footer-summary')).toHaveTextContent(
			'3.8K queries · 108 agents'
		);
		expect(screen.getByTestId('database-size-indicator')).toHaveTextContent('10.0 MB');
		expect(screen.queryByText('Press Esc to close')).not.toBeInTheDocument();
		// The range label is redundant with the header's own time-range select.
		expect(screen.queryByText('Showing Last 30 Days')).not.toBeInTheDocument();
	});

	it('draws a warning in the warning color', () => {
		vi.mocked(usePhoneLayout).mockReturnValue(true);
		render(
			<>
				<Publisher tab="cue" summary="Cue stats start Dec 10, 2026" tone="warning" />
				<Footer viewMode="cue" />
			</>
		);
		expect(screen.getByTestId('usage-dashboard-footer-summary')).toHaveStyle({
			color: theme.colors.warning,
		});
	});

	it('falls back to the range label when the tab publishes no summary', () => {
		vi.mocked(usePhoneLayout).mockReturnValue(true);
		render(<Footer fallbackSummary={null} />);

		expect(screen.getByTestId('usage-dashboard-footer-summary')).toHaveTextContent(
			'Showing Last 30 Days'
		);
	});
});
