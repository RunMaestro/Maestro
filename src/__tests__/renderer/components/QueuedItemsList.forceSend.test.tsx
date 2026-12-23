/**
 * A message the user Force Sent can still be waiting in the queue (its tab's context
 * had to be translated first, so it was queued behind the head). Its `forceParallel`
 * stamp says how it runs once sent, not that it was sent: the card must still offer
 * Force Send, as the Execution Queue modal does, or the forced message has no way out.
 */

import { describe, it, expect, vi } from 'vitest';
import { screen, fireEvent, act, within } from '@testing-library/react';
import { QueuedItemsList } from '../../../renderer/components/QueuedItemsList';
import type { ForceSendEligibility } from '../../../renderer/utils/executionQueue';
import type { QueuedItem } from '../../../renderer/types';
import { AA_CONTRAST, contrastRatio, transparentize } from '../../../shared/colorContrast';
import { mockTheme } from '../../helpers/mockTheme';
import { renderWithLayerStack } from '../../helpers/renderWithLayerStack';

const head: QueuedItem = {
	id: 'head',
	timestamp: 1,
	tabId: 'tab-1',
	type: 'message',
	text: 'queued first',
};

const forced: QueuedItem = {
	id: 'forced',
	timestamp: 2,
	tabId: 'tab-1',
	type: 'message',
	text: 'forced while the other tab worked',
	forceParallel: true,
};

const eligible: ForceSendEligibility = {
	targetTabBusy: false,
	otherBusyTabs: [{ id: 'tab-2', displayName: 'Other' }],
	requiresParallel: true,
	canForce: true,
};

function renderQueue(onForceSend = vi.fn()) {
	renderWithLayerStack(
		<QueuedItemsList
			executionQueue={[head, forced]}
			theme={mockTheme}
			forcedParallelEnabled
			getForceSendContext={() => eligible}
			onForceSendQueuedItem={onForceSend}
		/>
	);
	return onForceSend;
}

/** The confirmation modal's Force Send, not a card's. */
const confirmButton = () =>
	within(screen.getByRole('dialog')).getByRole('button', { name: 'Force Send' });

describe('QueuedItemsList Force Send on a forced message still waiting', () => {
	it('keeps held text readable and Resume independent of Force Send', async () => {
		const onResume = vi.fn();
		const onForceSend = vi.fn();
		renderWithLayerStack(
			<QueuedItemsList
				executionQueue={[{ ...forced, paused: true }]}
				theme={mockTheme}
				forcedParallelEnabled
				getForceSendContext={() => eligible}
				onForceSendQueuedItem={onForceSend}
				onTogglePauseQueuedItem={onResume}
			/>
		);

		// Even against the plain transcript, fading a parent can make the
		// message illegible while its own text color still passes contrast.
		let alpha = 1;
		const message = await screen.findByText(/forced while the other tab worked/);
		for (let el: HTMLElement | null = message; el; el = el.parentElement) {
			alpha *= Number(getComputedStyle(el).opacity || 1);
		}
		const { textMain, bgMain } = mockTheme.colors;
		expect(contrastRatio(transparentize(textMain, bgMain, alpha), bgMain)).toBeGreaterThanOrEqual(
			AA_CONTRAST
		);
		expect(screen.getByRole('button', { name: 'Force Send' })).toHaveAttribute(
			'aria-disabled',
			'false'
		);
		fireEvent.click(screen.getByTitle(/^Resume this message/));
		expect(onResume).toHaveBeenCalledWith(forced.id);
		expect(onForceSend).not.toHaveBeenCalled();
	});

	it('offers Force Send on both cards, and the forced one sends', () => {
		const onForceSend = renderQueue();
		const buttons = screen.getAllByRole('button', { name: 'Force Send' });
		expect(buttons).toHaveLength(2);

		fireEvent.click(buttons[1]);
		fireEvent.click(confirmButton());
		expect(onForceSend).toHaveBeenCalledWith('forced');
	});

	it('the Forced Parallel shortcut reaches the newest forced message', () => {
		const onForceSend = renderQueue();
		act(() => {
			window.dispatchEvent(new Event('maestro:triggerForceSendQueued'));
		});
		expect(screen.getByText('Force Send Message?')).toBeTruthy();
		fireEvent.click(confirmButton());
		expect(onForceSend).toHaveBeenCalledWith('forced');
	});
});
