import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { SharingNote } from '../../../../renderer/components/PianolaDashboard/Instructions';
import { STARTER_INSTRUCTIONS } from '../../../../shared/pianola/turn/instructions';

describe('what the words about pushing mean', () => {
	it('says yes for the plain sentence, and that it has to be saved first', () => {
		const { rerender } = render(<SharingNote words={STARTER_INSTRUCTIONS} />);
		expect(screen.getByRole('status').textContent).toMatch(/^These words allow Pianola to push/);
		rerender(<SharingNote words={STARTER_INSTRUCTIONS} unsaved />);
		expect(screen.getByRole('status').textContent).toMatch(/^Once you save them/);
	});

	it('says no at once for a wording a person would take for a yes, with one that works', () => {
		render(
			<SharingNote words="Push feature branches and open pull requests, I look at them in the morning." />
		);
		expect(screen.getByText(/does not allow Pianola to push/).textContent).toContain(
			'Push feature branches and open pull requests when the work is done.'
		);
	});

	it('stays quiet beside an agent whose own words change nothing about it', () => {
		const { container } = render(
			<SharingNote quiet words={`${STARTER_INSTRUCTIONS}\nBe brief.`} />
		);
		expect(container.textContent).toBe('');
	});
});
