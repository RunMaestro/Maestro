/**
 * Studio's early send of a queued message. Stopping the turn also gives up a retry, and with it
 * the message that retry holds, so such a message must not offer to be sent that way.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, screen } from '@testing-library/react';
import { QueuedItemsList } from '../../../renderer/components/QueuedItemsList';
import { useSettingsStore } from '../../../renderer/stores/settingsStore';
import type { QueuedItem } from '../../../renderer/types';
import { mockTheme } from '../../helpers/mockTheme';
import { renderWithLayerStack } from '../../helpers/renderWithLayerStack';

const item: QueuedItem = {
	id: 'q1',
	timestamp: 1,
	tabId: 'tab-1',
	type: 'message',
	text: 'Then run the tests',
};

const setStudio = (studio: boolean) =>
	useSettingsStore.setState((s) => ({ encoreFeatures: { ...s.encoreFeatures, studio } }));

function renderQueue(queued: QueuedItem) {
	const onStopAndSend = vi.fn();
	renderWithLayerStack(
		<QueuedItemsList
			executionQueue={[queued]}
			theme={mockTheme}
			onStopAndSendQueuedItem={onStopAndSend}
		/>
	);
	return onStopAndSend;
}

describe('Stop and send in Studio', () => {
	beforeEach(() => setStudio(true));
	afterEach(() => setStudio(false));

	it('is offered for a message that only waits for the turn', () => {
		const onStopAndSend = renderQueue(item);
		fireEvent.click(screen.getByRole('button', { name: 'Stop and send' }));
		expect(onStopAndSend).toHaveBeenCalledWith('q1');
	});

	it('is not offered for a message a retry holds', () => {
		renderQueue({ ...item, hostHeldForRetry: true });
		expect(screen.queryByRole('button', { name: 'Stop and send' })).toBeNull();
	});
});
