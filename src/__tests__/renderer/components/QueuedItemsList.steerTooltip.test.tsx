/**
 * The Steer button on a queued card explains itself on hover. A dimmed button
 * with only a native `title` read as broken: the reason it is blocked has to
 * appear the moment the pointer lands on it.
 */

import { describe, it, expect, vi } from 'vitest';
import { screen, fireEvent } from '@testing-library/react';
import { QueuedItemsList } from '../../../renderer/components/QueuedItemsList';
import { describeSteerBlocked } from '../../../renderer/utils/executionQueue';
import type { SteerEligibility } from '../../../renderer/utils/executionQueue';
import type { QueuedItem } from '../../../renderer/types';
import { mockTheme } from '../../helpers/mockTheme';
import { renderWithLayerStack } from '../../helpers/renderWithLayerStack';

const item: QueuedItem = {
	id: 'q1',
	timestamp: 1,
	tabId: 'tab-1',
	type: 'message',
	text: 'Look at this screenshot',
	images: ['data:image/png;base64,AAAA'],
};

function renderCard(eligibility: SteerEligibility, onSteer = vi.fn()) {
	renderWithLayerStack(
		<QueuedItemsList
			executionQueue={[item]}
			theme={mockTheme}
			getSteerContext={() => eligibility}
			onSteerQueuedItem={onSteer}
		/>
	);
	return onSteer;
}

describe('QueuedItemsList Steer tooltip', () => {
	it('shows why a dimmed Steer button is blocked on hover, and the click does nothing', () => {
		const onSteer = renderCard({ canSteer: false, blockedReason: 'has-images' });
		const reason = describeSteerBlocked('has-images');
		const button = screen.getByRole('button', { name: `Steer: ${reason}` });

		expect(button.getAttribute('aria-disabled')).toBe('true');
		expect(screen.queryByRole('tooltip')).toBeNull();

		fireEvent.mouseEnter(button.parentElement as HTMLElement);
		expect(screen.getByRole('tooltip').textContent).toBe(reason);

		fireEvent.click(button);
		expect(onSteer).not.toHaveBeenCalled();
	});

	it('describes what Steer does when it is available', () => {
		const onSteer = renderCard({ canSteer: true });
		const button = screen.getByRole('button', { name: 'Steer' });

		fireEvent.mouseEnter(button.parentElement as HTMLElement);
		expect(screen.getByRole('tooltip').textContent).toMatch(/turn that is running now/);

		fireEvent.click(button);
		expect(onSteer).toHaveBeenCalledWith('q1');
	});
});
