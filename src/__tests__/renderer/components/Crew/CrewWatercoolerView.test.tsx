/**
 * @vitest-environment jsdom
 */

import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { mockTheme } from '../../../helpers/mockTheme';
import { CrewWatercoolerView } from '../../../../renderer/components/Crew/CrewWatercoolerView';
import type { CrewBanterEvent } from '../../../../shared/crew/types';

function makeBanterEvent(overrides: Partial<CrewBanterEvent> = {}): CrewBanterEvent {
	return {
		banterId: 'b-1',
		personaId: 'edgelord',
		alterEgoId: 'ruckus-ronnie',
		kind: 'pip',
		mode: 'deterministic',
		promptLabel: 'Mock 1-on-1 PIP Card',
		reply: 'Token Diet PIP issued: 3 retries on a 12-line diff. Hydrate and write a unit test.',
		receiptRefs: ['run-99'],
		nonVvBadge: true,
		createdAtMs: Date.now() - 60_000,
		...overrides,
	};
}

describe('CrewWatercoolerView', () => {
	it('switches global Banter Level and discloses $0 deterministic default + auto-suppress-on-error', () => {
		const onLevelChange = vi.fn();

		const { rerender } = render(
			<CrewWatercoolerView
				theme={mockTheme}
				colorBlindMode={false}
				banterLevelOverride="playful"
				autoSuppressedOverride={true}
				banterHistoryOverride={[]}
				onBanterLevelChange={onLevelChange}
			/>
		);

		expect(screen.getByTestId('crew-watercooler-cost-disclosure').textContent).toContain(
			'$0 deterministic default'
		);
		expect(screen.getByTestId('crew-watercooler-auto-suppressed')).toBeTruthy();

		fireEvent.click(screen.getByTestId('crew-banter-level-unhinged-lite'));
		expect(onLevelChange).toHaveBeenCalledWith('unhinged-lite');

		rerender(
			<CrewWatercoolerView
				theme={mockTheme}
				colorBlindMode={false}
				banterLevelOverride="off"
				autoSuppressedOverride={false}
				banterHistoryOverride={[]}
				onBanterLevelChange={onLevelChange}
			/>
		);
		expect(screen.getByTestId('crew-watercooler-off-notice')).toBeTruthy();
		expect(screen.queryByTestId('crew-action-poke')).toBeNull();
	});

	it('triggers Desk Poke, Roast, Coffee Run, and Mock PIP Card with Non-VV badge and <=280 char cap', async () => {
		const longReply = 'X'.repeat(350);
		const onTriggerBanter = vi.fn().mockResolvedValue(
			makeBanterEvent({
				kind: 'pip',
				reply: longReply,
			})
		);

		render(
			<CrewWatercoolerView
				theme={mockTheme}
				colorBlindMode={false}
				banterLevelOverride="playful"
				banterHistoryOverride={[makeBanterEvent()]}
				onTriggerBanter={onTriggerBanter}
			/>
		);

		fireEvent.click(screen.getByTestId('crew-action-pip'));
		await waitFor(() => {
			expect(screen.getByTestId('crew-watercooler-latest-card')).toBeTruthy();
		});

		expect(onTriggerBanter).toHaveBeenCalledWith('pip', expect.any(String), undefined);
		expect(screen.getByTestId('crew-pip-non-vv-badge').textContent).toContain(
			'Watercooler · Just for Fun · Non-VV'
		);
		const cardText =
			screen.getByTestId('crew-watercooler-latest-card').querySelector('p')?.textContent ?? '';
		expect(cardText.length).toBeLessThanOrEqual(280);
	});

	it('submits Manager Stamp & Kudos strictly as Non-VV roster action', async () => {
		const onAwardKudos = vi.fn().mockResolvedValue(undefined);

		render(
			<CrewWatercoolerView
				theme={mockTheme}
				colorBlindMode={false}
				banterLevelOverride="playful"
				banterHistoryOverride={[]}
				onAwardKudos={onAwardKudos}
			/>
		);

		fireEvent.click(screen.getByTestId('crew-kudos-stamp-Promoted'));
		fireEvent.change(screen.getByTestId('crew-kudos-note-input'), {
			target: { value: 'Caught race condition before release' },
		});
		fireEvent.click(screen.getByTestId('crew-kudos-submit-btn'));

		await waitFor(() => {
			expect(onAwardKudos).toHaveBeenCalledWith(
				expect.objectContaining({
					action: 'kudos',
					stamp: 'Promoted',
					note: 'Caught race condition before release',
				})
			);
		});
	});
});
