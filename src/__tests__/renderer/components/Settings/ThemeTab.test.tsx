/**
 * Behavioral regression tests for theme resolution, ThemeTab keyboard navigation,
 * Follow System slot routing for light custom themes, and CustomThemeBuilder
 * live WCAG contrast badges.
 */

import React from 'react';
import { describe, it, expect, beforeEach } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import { THEMES } from '../../../../renderer/constants/themes';
import { useSettingsStore } from '../../../../renderer/stores/settingsStore';
import { useResolvedTheme } from '../../../../renderer/hooks/ui/useResolvedTheme';
import { ThemeTab } from '../../../../renderer/components/Settings/tabs/ThemeTab';
import { LayerStackProvider } from '../../../../renderer/contexts/LayerStackContext';
import { resetAllStores } from '../../../helpers/resetStores';

function ResolvedThemeProbe() {
	const resolved = useResolvedTheme();
	return (
		<div data-testid="resolved-theme" data-id={resolved.id} data-mode={resolved.mode}>
			{resolved.mode}
		</div>
	);
}

describe('Theme resolution and ThemeTab behavior', () => {
	beforeEach(() => {
		resetAllStores();
	});

	it('derives light or dark mode for the custom theme from bgMain luminance', () => {
		useSettingsStore.setState({
			activeThemeId: 'custom',
			themeFollowSystem: false,
			customThemeColors: { ...THEMES['github-light'].colors },
		});

		const { rerender } = render(<ResolvedThemeProbe />);
		expect(screen.getByTestId('resolved-theme')).toHaveAttribute('data-mode', 'light');

		useSettingsStore.setState({
			customThemeColors: { ...THEMES.dracula.colors },
		});
		rerender(<ResolvedThemeProbe />);
		expect(screen.getByTestId('resolved-theme')).toHaveAttribute('data-mode', 'dark');
	});

	it('lets Tab move out of the theme picker and cycles themes with Arrow keys', () => {
		useSettingsStore.setState({
			activeThemeId: 'dracula',
			themeFollowSystem: false,
		});

		render(
			<LayerStackProvider>
				<ThemeTab theme={THEMES.dracula} themes={THEMES} />
			</LayerStackProvider>
		);

		const draculaBtn = screen.getByRole('button', { name: 'Dracula' });
		expect(draculaBtn).not.toHaveAttribute('tabindex', '-1');

		// Tab is NOT hijacked by the theme picker wrapper
		const tabEvent = new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true });
		draculaBtn.dispatchEvent(tabEvent);
		expect(tabEvent.defaultPrevented).toBe(false);

		// ArrowRight selects the next theme (Monokai)
		fireEvent.keyDown(draculaBtn, { key: 'ArrowRight' });
		expect(useSettingsStore.getState().activeThemeId).toBe('monokai');

		// Custom closes the ring, so ArrowLeft from the first theme lands on it, and Tab reaches it.
		fireEvent.keyDown(draculaBtn, { key: 'ArrowLeft' });
		expect(useSettingsStore.getState().activeThemeId).toBe('custom');
		const customBtn = screen.getByRole('button', { name: 'Custom' });
		expect(customBtn).not.toHaveAttribute('tabindex', '-1');
		fireEvent.keyDown(customBtn, { key: 'ArrowRight' });
		expect(useSettingsStore.getState().activeThemeId).toBe('dracula');
	});

	it('routes a light custom theme into the light slot when Follow System Appearance is enabled', () => {
		useSettingsStore.setState({
			themeFollowSystem: true,
			lightThemeId: 'github-light',
			darkThemeId: 'dracula',
			customThemeColors: { ...THEMES['github-light'].colors },
		});

		render(
			<LayerStackProvider>
				<ThemeTab theme={THEMES['github-light']} themes={THEMES} />
			</LayerStackProvider>
		);

		fireEvent.click(screen.getByRole('button', { name: 'Custom' }));
		expect(useSettingsStore.getState().lightThemeId).toBe('custom');
		expect(useSettingsStore.getState().darkThemeId).toBe('dracula');
	});

	it('displays inferred mode and live WCAG contrast badges in CustomThemeBuilder', () => {
		useSettingsStore.setState({
			activeThemeId: 'custom',
			themeFollowSystem: false,
			customThemeColors: {
				...THEMES['github-light'].colors,
				textDim: '#ffffff', // 1.0:1 against #ffffff bgMain -> Fail
			},
		});

		render(
			<LayerStackProvider>
				<ThemeTab theme={THEMES['github-light']} themes={THEMES} />
			</LayerStackProvider>
		);

		expect(screen.getByTestId('custom-theme-inferred-mode')).toHaveTextContent('Detected: Light');
		expect(screen.getByTestId('custom-contrast-body')).toHaveTextContent('AA');
		expect(screen.getByTestId('custom-contrast-dim')).toHaveTextContent('1.0:1');
		expect(screen.getByTestId('custom-contrast-dim')).toHaveTextContent('Fail');
		expect(screen.getByTestId('custom-contrast-accent')).toHaveTextContent('AA');
	});

	it('measures shorthand, named and hsl colors, and grades nothing it cannot measure', () => {
		useSettingsStore.setState({
			activeThemeId: 'custom',
			themeFollowSystem: false,
			customThemeColors: {
				...THEMES['github-light'].colors,
				bgMain: 'white',
				textMain: '#fff',
				textDim: 'hsl(0, 0%, 100%)',
				accent: 'oklch(0.6 0.1 200)',
			},
		});

		render(
			<LayerStackProvider>
				<ThemeTab theme={THEMES['github-light']} themes={THEMES} />
			</LayerStackProvider>
		);

		expect(screen.getByTestId('custom-theme-inferred-mode')).toHaveTextContent('Detected: Light');
		expect(screen.getByTestId('custom-contrast-body')).toHaveTextContent('1.0:1');
		expect(screen.getByTestId('custom-contrast-dim')).toHaveTextContent('1.0:1');
		expect(screen.getByTestId('custom-contrast-accent')).toHaveTextContent('n/a');
	});
});
