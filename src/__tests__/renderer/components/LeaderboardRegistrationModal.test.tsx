/**
 * The leaderboard registration hangs in the same gilt frame and velvet bar as
 * About, which opens it, while keeping its own close, Escape and layer. Its
 * Push Up and Push Difference must move the server's total, not just the profile.
 */

import { fireEvent, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mockTheme } from '../../helpers/mockTheme';
import { renderWithLayerStack } from '../../helpers/renderWithLayerStack';
import { LeaderboardRegistrationModal } from '../../../renderer/components/LeaderboardRegistrationModal';
import { resetLeaderboardTicksForTests } from '../../../renderer/services/leaderboard';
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
			onSyncStats={vi.fn()}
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

	describe('sending time for a registered user', () => {
		const HOUR = 3_600_000;
		const handles = {
			githubUsername: 'octocat',
			discordUsername: 'discorder',
			blueskyHandle: 'user.bsky.social',
		};
		let serverMs: number;

		/** Render against a server that only adds up `deltaMs`, as production does. */
		function renderWithLocalTotal(cumulativeTimeMs: number) {
			const registration = { ...REGISTERED, ...handles };
			useSettingsStore.setState((state) => ({
				leaderboardRegistration: registration,
				autoRunStats: { ...state.autoRunStats, cumulativeTimeMs },
			}));
			vi.mocked(window.maestro.leaderboard.submit).mockImplementation(async (data) => {
				serverMs += data.deltaMs ?? 0;
				return { success: true, message: 'ok' };
			});
			vi.mocked(window.maestro.leaderboard.sync).mockImplementation(
				async () => ({ success: true, found: true, data: { cumulativeTimeMs: serverMs } }) as never
			);
			renderRegistration(registration);
		}

		beforeEach(() => {
			serverMs = 100 * HOUR;
			resetLeaderboardTicksForTests();
			vi.mocked(window.maestro.leaderboard.submit).mockClear();
			vi.mocked(window.maestro.settings.get).mockResolvedValue(undefined);
		});

		afterEach(() => {
			useSettingsStore.setState({ leaderboardRegistration: null });
		});

		it('Push Up brings the server total up to the local one and says how much it sent', async () => {
			renderWithLocalTotal(104.5 * HOUR);

			fireEvent.click(screen.getByText('Push Up'));

			expect(
				await screen.findByText('Profile submitted! Pushed 4h 30m to the leaderboard.')
			).toBeInTheDocument();
			expect(serverMs).toBe(104.5 * HOUR);
		});

		it('Push Up keeps the handles it just saved when it sends the time', async () => {
			renderWithLocalTotal(104 * HOUR);

			fireEvent.click(screen.getByText('Push Up'));
			await screen.findByText(/Pushed 4h 0m/);

			// The profile, then the time. The server clears a handle that is left out.
			const { calls } = vi.mocked(window.maestro.leaderboard.submit).mock;
			expect(calls).toHaveLength(2);
			for (const [data] of calls) expect(data).toMatchObject(handles);
		});

		it('Push Up does not claim to have sent time the server already has', async () => {
			renderWithLocalTotal(100 * HOUR);

			fireEvent.click(screen.getByText('Push Up'));

			expect(await screen.findByText(/already level with this machine/)).toBeInTheDocument();
			expect(serverMs).toBe(100 * HOUR);
		});

		it('Push Up reports time that did not get through, and can be retried', async () => {
			renderWithLocalTotal(104 * HOUR);
			vi.mocked(window.maestro.leaderboard.sync).mockResolvedValueOnce({
				success: false,
				found: false,
				error: 'offline',
			} as never);

			fireEvent.click(screen.getByText('Push Up'));
			expect(
				await screen.findByText(/not all of your time reached the leaderboard/)
			).toBeInTheDocument();
			expect(serverMs).toBe(100 * HOUR);

			fireEvent.click(screen.getByText('Push Up'));
			expect(await screen.findByText(/Pushed 4h 0m/)).toBeInTheDocument();
			expect(serverMs).toBe(104 * HOUR);
		});

		it('Push Difference sends what a Pull Down measured, once', async () => {
			renderWithLocalTotal(104 * HOUR);

			fireEvent.click(screen.getByText('Pull Down'));
			fireEvent.click(await screen.findByText('Push Difference'));

			expect(await screen.findByText(/Pushed 4h 0m to the leaderboard/)).toBeInTheDocument();
			expect(serverMs).toBe(104 * HOUR);
			expect(screen.queryByText('Push Difference')).not.toBeInTheDocument();
		});
	});
});
