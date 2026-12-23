import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent, within } from '@testing-library/react';
import { ReviewCommentCard } from '../../../renderer/components/ReviewComments';
import { mockTheme } from '../../helpers/mockTheme';

describe('ReviewCommentCard', () => {
	it('puts the edit and remove buttons on the header row, right after the location', () => {
		const onEdit = vi.fn();
		const onRemove = vi.fn();
		render(
			<ReviewCommentCard
				theme={mockTheme}
				location="docs/plan.md:3-4"
				body="Split this step."
				onEdit={onEdit}
				onRemove={onRemove}
			/>
		);

		const location = screen.getByText('docs/plan.md:3-4');
		const header = location.parentElement as HTMLElement;
		const edit = within(header).getByRole('button', { name: 'Edit comment on docs/plan.md:3-4' });
		const remove = within(header).getByRole('button', {
			name: 'Remove comment on docs/plan.md:3-4',
		});
		expect(Array.from(header.children)).toEqual([location, edit, remove]);
		expect(header.nextElementSibling).toBe(screen.getByText('Split this step.'));

		fireEvent.click(edit);
		expect(onEdit).toHaveBeenCalledTimes(1);
		fireEvent.click(remove);
		expect(onRemove).toHaveBeenCalledTimes(1);
	});
});
