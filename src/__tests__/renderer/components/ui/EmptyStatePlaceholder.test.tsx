/**
 * The empty-state painting slot: the art is decoration, so it must be hidden
 * from assistive tech, load lazily, and take the icon's place rather than
 * stacking with it. Copy and actions render exactly as before.
 */

import { describe, it, expect } from 'vitest';
import { render, screen } from '@testing-library/react';
import { EmptyStatePlaceholder } from '../../../../renderer/components/ui/EmptyStatePlaceholder';
import { mockTheme } from '../../../helpers/mockTheme';

describe('EmptyStatePlaceholder art', () => {
	it('draws a decorative, lazy painting in place of the icon', () => {
		const { container } = render(
			<EmptyStatePlaceholder
				theme={mockTheme}
				icon={<span data-testid="icon" />}
				art="/patron.webp"
				title="Waiting for your cue"
				titleTone="heading"
				description="Build event-driven automations by connecting triggers to agents"
				action={<button>Create your first pipeline</button>}
			/>
		);
		const img = container.querySelector('img[data-empty-state-art]');
		expect(img?.getAttribute('src')).toBe('/patron.webp');
		expect(img?.getAttribute('alt')).toBe('');
		expect(img?.getAttribute('aria-hidden')).toBe('true');
		expect(img?.getAttribute('loading')).toBe('lazy');
		expect(screen.queryByTestId('icon')).toBeNull();
		expect(screen.getByRole('heading', { name: 'Waiting for your cue' })).toBeTruthy();
		expect(screen.getByText(/connecting triggers to agents/)).toBeTruthy();
		expect(screen.getByRole('button', { name: 'Create your first pipeline' })).toBeTruthy();
	});

	it('keeps the icon and the quiet title when no art is given', () => {
		const { container } = render(
			<EmptyStatePlaceholder
				theme={mockTheme}
				icon={<span data-testid="icon" />}
				title="No matches"
			/>
		);
		expect(container.querySelector('img')).toBeNull();
		expect(screen.getByTestId('icon')).toBeTruthy();
		expect(screen.queryByRole('heading')).toBeNull();
	});
});
