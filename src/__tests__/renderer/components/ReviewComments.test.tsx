import type React from 'react';
import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent, within } from '@testing-library/react';
import { ReviewCommentCard, ReviewTray } from '../../../renderer/components/ReviewComments';
import { LayerStackProvider } from '../../../renderer/contexts/LayerStackContext';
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

describe('ReviewTray destination', () => {
	const tray = (extra: Partial<React.ComponentProps<typeof ReviewTray>> = {}) => (
		<LayerStackProvider>
			<ReviewTray
				theme={mockTheme}
				comments={[{ id: 'c', body: 'Fix it.' }] as never}
				formatLocation={() => 'docs/plan.md:3'}
				outdatedIds={new Set()}
				targetName="Builder"
				onEdit={vi.fn()}
				onRemove={vi.fn()}
				onDiscard={vi.fn()}
				onSend={vi.fn()}
				onEditInComposer={vi.fn()}
				{...extra}
			/>
		</LayerStackProvider>
	);

	it('offers the tabs it is given and reports the one picked', () => {
		const onChange = vi.fn();
		render(
			tray({
				destination: {
					options: [
						{ value: 'new', label: 'New Tab' },
						{ value: 'tab-b', label: 'Beta' },
					],
					value: 'new',
					onChange,
				},
			})
		);
		const trigger = screen.getByTestId('review-destination');
		expect(trigger).toHaveTextContent('New Tab');
		fireEvent.click(trigger);
		fireEvent.click(screen.getByText('Beta'));
		expect(onChange).toHaveBeenCalledWith('tab-b');
	});

	it('has no dropdown without a destination, and holds both ways out while sending', () => {
		render(tray({ sending: true }));
		expect(screen.queryByTestId('review-destination')).toBeNull();
		expect(screen.getByTestId('review-send')).toBeDisabled();
		expect(screen.getByTestId('review-edit-in-composer')).toBeDisabled();
	});
});
