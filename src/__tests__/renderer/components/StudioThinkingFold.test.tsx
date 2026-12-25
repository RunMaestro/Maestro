import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen } from '@testing-library/react';
import { StudioThinkingFold } from '../../../renderer/components/TerminalOutput/components/StudioThinkingFold';
import { useSettingsStore } from '../../../renderer/stores/settingsStore';
import { THEMES } from '../../../shared/themes';

const theme = THEMES.dracula;

describe('StudioThinkingFold', () => {
	beforeEach(() => {
		useSettingsStore.setState((s) => ({
			encoreFeatures: { ...s.encoreFeatures, studio: true },
		}));
	});

	it('skips calling a lazy Classic fallback factory when Studio mode is active', () => {
		const renderClassic = vi.fn(() => <div data-testid="classic-child">classic</div>);
		render(
			<StudioThinkingFold theme={theme} text={'**Step 1**\nChecking files'} isStreaming>
				{renderClassic}
			</StudioThinkingFold>
		);

		expect(renderClassic).not.toHaveBeenCalled();
		expect(screen.queryByTestId('classic-child')).toBeNull();
		expect(screen.getByText('Step 1')).toBeTruthy();
	});

	it('renders a lazy Classic fallback factory when Studio mode is off', () => {
		useSettingsStore.setState((s) => ({
			encoreFeatures: { ...s.encoreFeatures, studio: false },
		}));
		const renderClassic = vi.fn(() => <div data-testid="classic-child">classic</div>);
		render(
			<StudioThinkingFold theme={theme} text="**Step 1**\nChecking files">
				{renderClassic}
			</StudioThinkingFold>
		);

		expect(renderClassic).toHaveBeenCalledTimes(1);
		expect(screen.getByTestId('classic-child')).toBeTruthy();
	});
});
