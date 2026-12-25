/**
 * @file ShowMoreButton.test.tsx
 * @description Label and click behaviour of the "Show N more" control under a
 * Usage Dashboard list: paged reveal, one-click reveal-all (no pageSize), and
 * the "Show fewer" collapse once nothing is hidden.
 */

import { describe, it, expect, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { ShowMoreButton } from '../../../../renderer/components/UsageDashboard/ShowMoreButton';
import { THEMES } from '../../../../shared/themes';

const theme = THEMES['dracula'];

describe('ShowMoreButton', () => {
	it('reveals a page at a time when given a pageSize', () => {
		const onShowMore = vi.fn();
		render(
			<ShowMoreButton
				hidden={12}
				pageSize={5}
				onShowMore={onShowMore}
				theme={theme}
				testId="more"
			/>
		);
		const button = screen.getByTestId('more');
		expect(button).toHaveTextContent('Show 5 more (12 hidden)');
		fireEvent.click(button);
		expect(onShowMore).toHaveBeenCalledTimes(1);
	});

	it('labels a reveal-all control without a page count when pageSize is omitted', () => {
		const onShowMore = vi.fn();
		render(<ShowMoreButton hidden={3} onShowMore={onShowMore} theme={theme} testId="more" />);
		const button = screen.getByTestId('more');
		expect(button).toHaveTextContent(/^Show 3 more$/);
		fireEvent.click(button);
		expect(onShowMore).toHaveBeenCalledTimes(1);
	});

	it('offers "Show fewer" once nothing is hidden, when a collapse handler is passed', () => {
		const onCollapse = vi.fn();
		render(
			<ShowMoreButton
				hidden={0}
				onShowMore={vi.fn()}
				onCollapse={onCollapse}
				theme={theme}
				testId="more"
			/>
		);
		const button = screen.getByTestId('more');
		expect(button).toHaveTextContent('Show fewer');
		fireEvent.click(button);
		expect(onCollapse).toHaveBeenCalledTimes(1);
	});

	it('renders nothing when nothing is hidden and no collapse handler is passed', () => {
		const { container } = render(
			<ShowMoreButton hidden={0} onShowMore={vi.fn()} theme={theme} testId="more" />
		);
		expect(container).toBeEmptyDOMElement();
	});
});
