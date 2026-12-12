/**
 * @vitest-environment jsdom
 */

import { describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { mockTheme } from '../../../helpers/mockTheme';
import { CrewWatercoolerView } from '../../../../renderer/components/Crew/CrewWatercoolerView';
import { useCrewStore } from '../../../../renderer/stores/crewStore';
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
		createdAtMs: 1_750_000_000_000 - 60_000,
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

	it('supports interactive Watercooler persona coffee chat, conversation starters, and persona switching', async () => {
		const onTriggerBanter = vi.fn().mockResolvedValue(
			makeBanterEvent({
				banterId: 'b-chat-1',
				personaId: 'rainmaker',
				kind: 'watercooler',
				mode: 'ai_spiced',
				promptLabel: 'How do you decide what to cut from scope?',
				reply:
					'I am Value Val. If a feature cannot prove its ROI in one sentence or adds maintenance rent without moving a user outcome, it goes below the cutline.',
			})
		);

		render(
			<CrewWatercoolerView
				theme={mockTheme}
				colorBlindMode={false}
				banterLevelOverride="playful"
				banterHistoryOverride={[]}
				onTriggerBanter={onTriggerBanter}
			/>
		);

		// Switch persona via 1-click avatar pill strip
		fireEvent.click(screen.getByTestId('crew-watercooler-persona-pill-rainmaker'));
		expect(screen.getByTestId('crew-watercooler-persona-bio').textContent).toContain('RainMaker');

		// Conversation starter triggers real watercooler chat with userMessage
		fireEvent.click(screen.getByTestId('crew-watercooler-starter-0'));
		await waitFor(() => {
			expect(onTriggerBanter).toHaveBeenCalledWith(
				'watercooler',
				'rainmaker',
				undefined,
				expect.stringContaining('Introduce yourself')
			);
		});

		// Free-form message via composer submits and renders in chat thread
		fireEvent.change(screen.getByTestId('crew-watercooler-chat-input'), {
			target: { value: 'How do you decide what to cut from scope?' },
		});
		fireEvent.click(screen.getByTestId('crew-watercooler-chat-send'));

		await waitFor(() => {
			expect(screen.getByTestId('crew-watercooler-chat-thread').textContent).toContain(
				'I am Value Val.'
			);
		});
	});

	it('handles Kudos IPC failure honestly, prevents double submit, and resets state across personas', async () => {
		let resolvePending: ((val: unknown) => void) | null = null;
		const applyRosterActionMock = vi
			.fn()
			.mockResolvedValueOnce(null)
			.mockImplementationOnce(
				() =>
					new Promise((resolve) => {
						resolvePending = resolve;
					})
			);
		useCrewStore.setState({
			error: 'Roster write failed',
			applyRosterAction: applyRosterActionMock,
		});

		render(
			<CrewWatercoolerView
				theme={mockTheme}
				colorBlindMode={false}
				banterLevelOverride="playful"
				banterHistoryOverride={[]}
			/>
		);

		const noteInput = screen.getByTestId('crew-kudos-note-input') as HTMLTextAreaElement;
		fireEvent.change(noteInput, { target: { value: 'Shipped clean fix' } });

		// IPC returns null -> shows error alert, does not claim awarded, preserves draft note
		fireEvent.click(screen.getByTestId('crew-kudos-submit-btn'));
		await waitFor(() => {
			expect(screen.getByTestId('crew-kudos-error').textContent).toContain('Award not saved');
		});
		expect(screen.queryByTestId('crew-kudos-saved')).toBeNull();
		expect(noteInput.value).toBe('Shipped clean fix');

		// Submitting lock prevents double-click duplicate submissions
		fireEvent.click(screen.getByTestId('crew-kudos-submit-btn'));
		fireEvent.click(screen.getByTestId('crew-kudos-submit-btn'));
		expect(applyRosterActionMock).toHaveBeenCalledTimes(2);
		expect((screen.getByTestId('crew-kudos-submit-btn') as HTMLButtonElement).disabled).toBe(true);

		resolvePending?.({ id: 'rainmaker', displayName: 'RainMaker' });
		await waitFor(() => {
			expect(screen.getByTestId('crew-kudos-saved')).toBeTruthy();
		});

		// Switching personas clears previous kudos receipt and draft note
		fireEvent.change(noteInput, { target: { value: 'Draft for persona A' } });
		fireEvent.click(screen.getByTestId('crew-watercooler-persona-pill-hipster'));
		expect(noteInput.value).toBe('');
		expect(screen.queryByTestId('crew-kudos-saved')).toBeNull();
		expect(screen.queryByTestId('crew-kudos-error')).toBeNull();
	});

	it('does not let a pending Kudos result from persona A clear persona B draft or receipt', async () => {
		let resolveRainmaker: ((value: unknown) => void) | null = null;
		const onAwardKudos = vi.fn(
			() =>
				new Promise((resolve) => {
					resolveRainmaker = resolve;
				})
		);

		render(
			<CrewWatercoolerView
				theme={mockTheme}
				colorBlindMode={false}
				banterHistoryOverride={[]}
				onAwardKudos={onAwardKudos}
			/>
		);

		const noteInput = screen.getByTestId('crew-kudos-note-input') as HTMLInputElement;
		fireEvent.change(noteInput, { target: { value: 'Note for RainMaker' } });
		fireEvent.click(screen.getByTestId('crew-kudos-submit-btn'));

		// Switch to Hipster before RainMaker's request settles and type a new note
		fireEvent.click(screen.getByTestId('crew-watercooler-persona-pill-hipster'));
		fireEvent.change(noteInput, { target: { value: 'Fresh Hipster kudos note' } });

		resolveRainmaker?.({ id: 'rainmaker', displayName: 'RainMaker' });
		await Promise.resolve();
		await Promise.resolve();

		expect((screen.getByTestId('crew-kudos-note-input') as HTMLInputElement).value).toBe(
			'Fresh Hipster kudos note'
		);
		expect(screen.queryByTestId('crew-kudos-saved')).toBeNull();
	});

	it('explicitly discloses external CLI AI synthesis before sending interactive chat when Local Inference is off', () => {
		useCrewStore.setState({
			settings: {
				configDirOverride: null,
				reposDirOverride: null,
				defaultBanterLevel: 'playful',
				banterMode: 'deterministic',
				spotlightAiPolishEnabled: false,
				spotlightProvider: 'claude',
				localInference: {
					enabled: false,
					endpoint: 'http://127.0.0.1:11434',
					protocol: 'ollama',
					model: '',
					timeoutMs: 12000,
				},
				powerUserMode: false,
				customDraftDirectiveTemplate: null,
				workspaceScope: 'current',
				defaultWindowMode: 'rolling_30d',
				autonomyLevel: 'critical_only',
				showLiveStatusBarChip: true,
				notifyOnGateRejection: true,
			},
		});

		const { rerender } = render(
			<CrewWatercoolerView
				theme={mockTheme}
				colorBlindMode={false}
				banterLevelOverride="playful"
				banterHistoryOverride={[]}
			/>
		);

		// Header and composer both disclose external CLI AI synthesis BEFORE any message is sent
		expect(screen.getByTestId('crew-watercooler-cost-disclosure').textContent).toContain(
			'Chat may use CLI AI'
		);
		const composerDisclosure = screen.getByTestId('crew-watercooler-composer-disclosure');
		expect(composerDisclosure.textContent).toContain('claude CLI provider (zero-tool)');
		expect(composerDisclosure.textContent).toContain('external');

		// When Local Inference is active, composer discloses loopback Local AI instead of external CLI
		act(() => {
			useCrewStore.setState((prev) => ({
				settings: prev.settings
					? {
							...prev.settings,
							localInference: {
								...prev.settings.localInference,
								enabled: true,
								model: 'qwen2.5:7b',
							},
						}
					: null,
			}));
		});
		rerender(
			<CrewWatercoolerView
				theme={mockTheme}
				colorBlindMode={false}
				banterLevelOverride="playful"
				banterHistoryOverride={[]}
			/>
		);
		expect(screen.getByTestId('crew-watercooler-composer-disclosure').textContent).toContain(
			'Local AI (qwen2.5:7b) over loopback'
		);
		expect(screen.getByTestId('crew-watercooler-composer-disclosure').textContent).not.toContain(
			'external'
		);
	});

	it('renders local-only hosted-mirror notice and never loads local banter history when a hosted peer is selected', () => {
		const loadBanterHistoryMock = vi.fn().mockResolvedValue(undefined);
		const selectFederationPeerMock = vi.fn().mockResolvedValue(null);
		useCrewStore.setState({
			selectedPeerId: 'peer-studio-mac',
			federationPeers: [
				{
					peerId: 'peer-studio-mac',
					hostLabel: 'studio-mac',
					connectionState: 'connected',
					stale: false,
					offline: false,
					readOnly: true,
					latencyMs: 12,
					lastSyncedAtMs: 1_750_000_000_000,
					activeTaskCount: 1,
					alertCount: 0,
				},
			],
			loadBanterHistory: loadBanterHistoryMock,
			selectFederationPeer: selectFederationPeerMock,
		});

		render(<CrewWatercoolerView theme={mockTheme} colorBlindMode={false} />);

		expect(screen.getByTestId('crew-watercooler-hosted-unavailable').textContent).toContain(
			'Watercooler is local-only'
		);
		expect(screen.queryByTestId('crew-watercooler-view')).toBeNull();
		expect(loadBanterHistoryMock).not.toHaveBeenCalled();

		fireEvent.click(screen.getByTestId('crew-watercooler-switch-local-btn'));
		expect(selectFederationPeerMock).toHaveBeenCalledWith(null);

		act(() => {
			useCrewStore.setState({ selectedPeerId: null, federationPeers: [] });
		});
	});

	it('preserves the chat draft and shows a retryable error when triggerBanter returns null, clearing only on success', async () => {
		const onTriggerBanter = vi.fn().mockResolvedValueOnce(null).mockResolvedValueOnce({
			id: 'banter-retry-1',
			kind: 'watercooler',
			personaId: 'neckbeard',
			targetPersonaId: null,
			promptLabel: 'Watercooler chat',
			reply: 'Now we are talking.',
			userMessage: 'Retryable watercooler message',
			aiSynthesized: false,
			createdAtMs: 1_750_000_000_000,
		});

		render(
			<CrewWatercoolerView
				theme={mockTheme}
				colorBlindMode={false}
				banterLevelOverride="playful"
				banterHistoryOverride={[]}
				onTriggerBanter={onTriggerBanter}
			/>
		);

		const input = screen.getByTestId('crew-watercooler-chat-input') as HTMLInputElement;
		fireEvent.change(input, { target: { value: 'Retryable watercooler message' } });
		fireEvent.click(screen.getByTestId('crew-watercooler-chat-send'));

		await waitFor(() => {
			expect(screen.getByTestId('crew-watercooler-chat-error')).toBeTruthy();
		});
		// Draft MUST stay intact after failure
		expect(input.value).toBe('Retryable watercooler message');

		// Retry succeeds -> clears draft and removes error
		fireEvent.click(screen.getByTestId('crew-watercooler-chat-retry'));
		await waitFor(() => {
			expect(input.value).toBe('');
		});
		expect(screen.queryByTestId('crew-watercooler-chat-error')).toBeNull();
		expect(onTriggerBanter).toHaveBeenCalledTimes(2);
	});
});
