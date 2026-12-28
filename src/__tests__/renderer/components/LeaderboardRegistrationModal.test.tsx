/**
 * The leaderboard registration hangs in the same gilt frame and velvet bar as
 * About, which opens it, while keeping its own close, Escape and layer.
 */

import { fireEvent, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { mockTheme } from '../../helpers/mockTheme';
import { renderWithLayerStack } from '../../helpers/renderWithLayerStack';
import { LeaderboardRegistrationModal } from '../../../renderer/components/LeaderboardRegistrationModal';
import { useSettingsStore } from '../../../renderer/stores/settingsStore';
import type { LeaderboardRegistration } from '../../../renderer/types';

const REGISTERED: LeaderboardRegistration = {
	email: 'conductor@example.com',
	displayName: 'Conductor',
	registeredAt: 1_700_000_000_000,
	emailConfirmed: true,
	authToken: 'a'.repeat(64),
};

function renderRegistration(existingRegistration: LeaderboardRegistration | null = null) {
	const onClose = vi.fn();
	const { autoRunStats, keyboardMasteryStats } = useSettingsStore.getState();
	renderWithLayerStack(
		<LeaderboardRegistrationModal
			theme={mockTheme}
			autoRunStats={autoRunStats}
			keyboardMasteryStats={keyboardMasteryStats}
			existingRegistration={existingRegistration}
			onClose={onClose}
			onSave={vi.fn()}
			onOptOut={vi.fn()}
		/>
	);
	return { onClose };
}

describe('LeaderboardRegistrationModal', () => {
	beforeEach(() => {
		useSettingsStore.setState({ modalSizes: {} });
	});

	it('hangs a new registration in the gilt frame under the velvet bar', () => {
		renderRegistration();

		expect(screen.getByTestId('theatre-modal-bar')).toHaveTextContent('Register for Leaderboard');
		expect(document.querySelector('[data-modal-frame] [data-testid="gilt-frame"]')).not.toBeNull();
	});

	it('names the update in the bar once registered', () => {
		renderRegistration(REGISTERED);

		expect(screen.getByTestId('theatre-modal-bar')).toHaveTextContent(
			'Update Leaderboard Registration'
		);
	});

	it('closes from the bar X and from Escape', async () => {
		const { onClose } = renderRegistration();

		fireEvent.click(screen.getByRole('button', { name: 'Close modal' }));
		expect(onClose).toHaveBeenCalledTimes(1);

		fireEvent.keyDown(window, { key: 'Escape' });
		await waitFor(() => expect(onClose).toHaveBeenCalledTimes(2));
	});
});
