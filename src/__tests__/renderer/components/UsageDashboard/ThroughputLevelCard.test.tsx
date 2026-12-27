import { describe, it, expect } from 'vitest';
import { render, screen } from '@testing-library/react';
import { ThroughputLevelCard } from '../../../../renderer/components/UsageDashboard/ThroughputLevelCard';
import { emptyTokenSpeedSummary } from '../../../../shared/tokenSpeed';
import { measureThroughput } from '../../../../shared/throughputLevels';
import { mockTheme as theme } from '../../../helpers/mockTheme';

const BEST = new Date(2026, 11, 15, 18, 0, 0).getTime();
const LATER = new Date(2026, 11, 20, 9, 0, 0).getTime();
const allTimeThroughput = measureThroughput(new Map([[BEST, 660 * 3600]]));

describe('ThroughputLevelCard', () => {
	it('names the all-time level, the next one, and the best day', () => {
		render(
			<ThroughputLevelCard
				speed={{ ...emptyTokenSpeedSummary(), allTimeThroughput, throughput: allTimeThroughput }}
				theme={theme}
			/>
		);
		expect(screen.getByTestId('throughput-level-name')).toHaveTextContent('Octet');
		expect(screen.getByTestId('throughput-level-next')).toHaveTextContent(
			'Next: Chamber Orchestra at 2,000 tok/s (7.2M output tokens in one hour)'
		);
		expect(screen.getByTestId('throughput-best-day')).toHaveTextContent(
			'27.5 tok/s (Rehearsal), Dec 15, 2026'
		);
		const full = screen
			.getAllByTestId('throughput-level-fill')
			.filter((el) => el.style.width === '100%');
		expect(full).toHaveLength(6);
		// The range holds the record itself, so it is not repeated.
		expect(screen.queryByTestId('throughput-range-hour')).not.toBeInTheDocument();
	});

	it("shows the range's own best hour without lowering the level", () => {
		render(
			<ThroughputLevelCard
				speed={{
					...emptyTokenSpeedSummary(),
					allTimeThroughput,
					throughput: measureThroughput(new Map([[LATER, 100 * 3600]])),
				}}
				theme={theme}
			/>
		);
		expect(screen.getByTestId('throughput-level-name')).toHaveTextContent('Octet');
		expect(screen.getByTestId('throughput-range-hour')).toHaveTextContent('100 tok/s (Solo)');
	});

	it('draws nothing until output has been measured', () => {
		const { container } = render(
			<ThroughputLevelCard speed={emptyTokenSpeedSummary()} theme={theme} />
		);
		expect(container).toBeEmptyDOMElement();
	});
});
