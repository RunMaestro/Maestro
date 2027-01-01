/** A callout with a fold marker opens and closes; one without stays as it was. */

import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { AlertCallout } from '../../../../renderer/components/Markdown/components/AlertCallout';
import { mockTheme } from '../../../helpers/mockTheme';

describe('AlertCallout folding', () => {
	const callout = (fold?: 'open' | 'closed') =>
		render(
			<AlertCallout type="note" theme={mockTheme} fold={fold}>
				<p>body</p>
			</AlertCallout>
		).container.querySelector('details');

	it('starts as its marker says', () => {
		expect(callout('closed')?.open).toBe(false);
		expect(callout('open')?.open).toBe(true);
	});

	it('is no disclosure without a marker', () => {
		expect(callout()).toBeNull();
		expect(screen.getByText('body')).toBeInTheDocument();
	});

	it('stays the way the reader left it across a re-render', () => {
		const view = (body: string) => (
			<AlertCallout type="note" theme={mockTheme} fold="closed">
				<p>{body}</p>
			</AlertCallout>
		);
		const { container, rerender } = render(view('one'));
		const details = container.querySelector('details')!;
		details.open = true;
		fireEvent(details, new Event('toggle'));
		rerender(view('two'));
		expect(details.open).toBe(true);
	});
});
