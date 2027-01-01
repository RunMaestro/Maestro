/**
 * The two title tones: a heading is announced as one, the quiet line is not,
 * and the icon, copy and action draw with either.
 */

import { describe, it, expect } from 'vitest';
import { render, screen } from '@testing-library/react';
import { EmptyStatePlaceholder } from '../../../../renderer/components/ui/EmptyStatePlaceholder';
import { mockTheme } from '../../../helpers/mockTheme';

describe('EmptyStatePlaceholder', () => {
	it('draws the icon, a heading, the description and the action', () => {
		render(
			<EmptyStatePlaceholder
				theme={mockTheme}
				icon={<span data-testid="icon" />}
				title="Waiting for your cue"
				titleTone="heading"
				description="Build event-driven automations by connecting triggers to agents"
				action={<button>Create your first pipeline</button>}
			/>
		);
		expect(screen.getByTestId('icon')).toBeTruthy();
		expect(screen.getByRole('heading', { name: 'Waiting for your cue' })).toBeTruthy();
		expect(screen.getByText(/connecting triggers to agents/)).toBeTruthy();
		expect(screen.getByRole('button', { name: 'Create your first pipeline' })).toBeTruthy();
	});

	it('keeps the title out of the heading outline by default', () => {
		render(
			<EmptyStatePlaceholder
				theme={mockTheme}
				icon={<span data-testid="icon" />}
				title="No matches"
			/>
		);
		expect(screen.getByTestId('icon')).toBeTruthy();
		expect(screen.queryByRole('heading')).toBeNull();
	});
});
