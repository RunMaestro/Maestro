import { describe, it, expect, beforeEach, vi } from 'vitest';
import { render, screen, fireEvent, act } from '@testing-library/react';
import { OnboardingSeriesHost } from '../../../renderer/components/OnboardingSeriesHost';
import { useOnboardingSeriesStore } from '../../../renderer/stores/onboardingSeriesStore';
import { selectModalOpen, useModalStore } from '../../../renderer/stores/modalStore';
import { useSettingsStore } from '../../../renderer/stores/settingsStore';
import { mockTheme } from '../../helpers/mockTheme';

const modalLoadSpies = vi.hoisted(() => ({
	typography: vi.fn(),
	theme: vi.fn(),
	updates: vi.fn(),
	agentPowers: vi.fn(),
}));

vi.mock('../../../renderer/components/TypographyChoiceModal', () => {
	modalLoadSpies.typography();
	return {
		TypographyChoiceModal: ({
			onDismiss,
			onOpenDisplaySettings,
		}: {
			onDismiss: () => void;
			onOpenDisplaySettings: () => void;
		}) => (
			<div data-testid="typography-modal">
				<button onClick={onDismiss}>Finish Typography</button>
				<button
					onClick={() => {
						onDismiss();
						onOpenDisplaySettings();
					}}
				>
					Fine-tune in Settings
				</button>
			</div>
		),
	};
});

vi.mock('../../../renderer/components/ThemeChoiceModal', () => {
	modalLoadSpies.theme();
	return {
		ThemeChoiceModal: ({ onDismiss }: { onDismiss: () => void }) => (
			<div data-testid="theme-modal">
				<button onClick={onDismiss}>Finish Theme</button>
			</div>
		),
	};
});

vi.mock('../../../renderer/components/UpdatesChoiceModal', () => {
	modalLoadSpies.updates();
	return {
		UpdatesChoiceModal: ({ onDismiss }: { onDismiss: () => void }) => (
			<div data-testid="updates-modal">
				<button onClick={onDismiss}>Finish Updates</button>
			</div>
		),
	};
});

vi.mock('../../../renderer/components/AgentPowersModal', () => {
	modalLoadSpies.agentPowers();
	return {
		AgentPowersModal: ({ onDismiss }: { onDismiss: () => void }) => (
			<div data-testid="agent-powers-modal">
				<button onClick={onDismiss}>Finish Agent Powers</button>
			</div>
		),
	};
});

describe('OnboardingSeriesHost', () => {
	beforeEach(() => {
		modalLoadSpies.typography.mockClear();
		modalLoadSpies.theme.mockClear();
		modalLoadSpies.updates.mockClear();
		modalLoadSpies.agentPowers.mockClear();
		useOnboardingSeriesStore.getState().stop();
		useSettingsStore.setState({
			typographyPromptSeen: false,
			themePromptSeen: false,
			updatesPromptSeen: false,
			agentPowersPromptSeen: false,
		});
	});

	it('renders nothing and does not load step modals when idle', () => {
		const { container } = render(
			<OnboardingSeriesHost
				theme={mockTheme}
				themes={{ dracula: mockTheme }}
				isReturningUser={false}
				onOpenSettings={vi.fn()}
				hasActiveAgent={false}
			/>
		);

		expect(container.firstChild).toBeNull();
		expect(modalLoadSpies.typography).not.toHaveBeenCalled();
		expect(modalLoadSpies.theme).not.toHaveBeenCalled();
		expect(modalLoadSpies.updates).not.toHaveBeenCalled();
		expect(modalLoadSpies.agentPowers).not.toHaveBeenCalled();
	});

	it('lazy-loads only the active step modal and advances through the series', async () => {
		useOnboardingSeriesStore.getState().start({
			audience: 'new',
			queue: ['typography', 'theme', 'updates', 'agentPowers'],
		});

		render(
			<OnboardingSeriesHost
				theme={mockTheme}
				themes={{ dracula: mockTheme }}
				isReturningUser={false}
				onOpenSettings={vi.fn()}
				hasActiveAgent={false}
			/>
		);

		// First step resolves on demand without loading later steps.
		expect(await screen.findByTestId('typography-modal')).toBeTruthy();
		expect(modalLoadSpies.typography).toHaveBeenCalledTimes(1);
		expect(modalLoadSpies.theme).not.toHaveBeenCalled();
		expect(modalLoadSpies.updates).not.toHaveBeenCalled();
		expect(modalLoadSpies.agentPowers).not.toHaveBeenCalled();

		// Dismissing marks typography seen and loads theme next.
		fireEvent.click(screen.getByText('Finish Typography'));
		expect(useSettingsStore.getState().typographyPromptSeen).toBe(true);
		expect(await screen.findByTestId('theme-modal')).toBeTruthy();
		expect(modalLoadSpies.theme).toHaveBeenCalledTimes(1);
		expect(modalLoadSpies.updates).not.toHaveBeenCalled();

		// Dismissing theme marks theme seen and loads updates next.
		fireEvent.click(screen.getByText('Finish Theme'));
		expect(useSettingsStore.getState().themePromptSeen).toBe(true);
		expect(await screen.findByTestId('updates-modal')).toBeTruthy();
		expect(modalLoadSpies.updates).toHaveBeenCalledTimes(1);
		expect(modalLoadSpies.agentPowers).not.toHaveBeenCalled();

		// Dismissing updates marks updates seen and loads agent powers last.
		fireEvent.click(screen.getByText('Finish Updates'));
		expect(useSettingsStore.getState().updatesPromptSeen).toBe(true);
		expect(await screen.findByTestId('agent-powers-modal')).toBeTruthy();
		expect(modalLoadSpies.agentPowers).toHaveBeenCalledTimes(1);

		// Final dismiss completes the series.
		fireEvent.click(screen.getByText('Finish Agent Powers'));
		expect(useSettingsStore.getState().agentPowersPromptSeen).toBe(true);
		expect(useOnboardingSeriesStore.getState().queue).toEqual([]);
	});

	it('skips persisting seen flags during a forced replay', async () => {
		useOnboardingSeriesStore.getState().start({
			audience: 'returning',
			queue: ['updates'],
			forced: true,
		});

		render(
			<OnboardingSeriesHost
				theme={mockTheme}
				themes={{ dracula: mockTheme }}
				isReturningUser={false}
				onOpenSettings={vi.fn()}
				hasActiveAgent={false}
			/>
		);

		expect(await screen.findByTestId('updates-modal')).toBeTruthy();
		fireEvent.click(screen.getByText('Finish Updates'));
		expect(useSettingsStore.getState().updatesPromptSeen).toBe(false);
		expect(useOnboardingSeriesStore.getState().queue).toEqual([]);
	});

	it('waits behind Settings, then goes on with the next step', async () => {
		useOnboardingSeriesStore.getState().start({ audience: 'new', queue: ['typography', 'theme'] });
		render(
			<OnboardingSeriesHost
				theme={mockTheme}
				themes={{ dracula: mockTheme }}
				isReturningUser={false}
				onOpenSettings={(tab) => useModalStore.getState().openModal('settings', { tab })}
				hasActiveAgent={false}
			/>
		);

		fireEvent.click(await screen.findByText('Fine-tune in Settings'));
		expect(selectModalOpen('settings')(useModalStore.getState())).toBe(true);
		await act(async () => {});
		expect(screen.queryByTestId('theme-modal')).toBeNull();

		act(() => useModalStore.getState().closeModal('settings'));
		expect(await screen.findByTestId('theme-modal')).toBeInTheDocument();
	});
});
