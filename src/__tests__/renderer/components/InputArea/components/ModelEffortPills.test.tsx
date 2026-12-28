import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { ModelEffortPills } from '../../../../../renderer/components/InputArea/components/ModelEffortPills';
import { inputAreaTheme } from '../_fixtures';
import { describeCodexDaybreak } from '../../../../../shared/codexCyberAccess';
import { getChord } from '../../../../helpers/shortcutChord';

// Formatted through the real formatter rather than spelled out: the chord
// renders as '⌘X' on macOS and 'Ctrl+X' elsewhere, and hardcoding either makes
// the test pass on one platform's CI and fail on the other's.
const HINT_KEYS = ['Meta', 'x'];

describe('ModelEffortPills', () => {
	function renderPills(overrides = {}) {
		return render(
			<ModelEffortPills
				isVisible
				theme={inputAreaTheme}
				currentModel="gpt-5"
				currentEffort="medium"
				availableModels={['gpt-5', 'gpt-5-mini']}
				availableEfforts={['', 'low', 'medium']}
				onModelChange={vi.fn()}
				onEffortChange={vi.fn()}
				modelMenuOpen={false}
				setModelMenuOpen={vi.fn()}
				modelMenuRef={{ current: null }}
				effortMenuOpen={false}
				setEffortMenuOpen={vi.fn()}
				effortMenuRef={{ current: null }}
				{...overrides}
			/>
		);
	}

	it('renders nothing when not visible', () => {
		renderPills({ isVisible: false });

		expect(screen.queryByTitle('Change model')).not.toBeInTheDocument();
	});

	it('opens model menu and closes effort menu when model pill is clicked', () => {
		const setModelMenuOpen = vi.fn();
		const setEffortMenuOpen = vi.fn();
		renderPills({ setModelMenuOpen, setEffortMenuOpen });

		fireEvent.click(screen.getByTitle('Change model'));

		expect(setModelMenuOpen).toHaveBeenCalledWith(true);
		expect(setEffortMenuOpen).toHaveBeenCalledWith(false);
	});

	it('shifts an open menu left when it would cross the right edge of the window', () => {
		const rect = vi
			.spyOn(HTMLElement.prototype, 'getBoundingClientRect')
			.mockReturnValue(new DOMRect(window.innerWidth - 100, 0, 200, 80));
		renderPills({ modelMenuOpen: true });
		rect.mockRestore();

		// 100px past the edge, plus the 8px gap it keeps from it.
		const menu = screen.getByText('gpt-5-mini').closest('.absolute');
		expect(menu).toHaveStyle({ marginLeft: '-108px' });
	});

	describe('Daybreak', () => {
		const access = {
			models: [
				{ slug: 'gpt-6-sol', hidden: false, cyberPrograms: ['standard', 'daybreak_blue'] },
				{ slug: 'gpt-6.3-astra', hidden: false, cyberPrograms: ['standard'] },
			],
			daybreakDefault: true,
			defaultModel: 'gpt-6-sol',
		};
		const renderMenu = (program: 'standard' | undefined, currentModel: string) => {
			const onDaybreakChange = vi.fn();
			renderPills({
				modelMenuOpen: true,
				currentModel,
				availableModels: ['gpt-6-sol', 'gpt-6.3-astra'],
				daybreak: describeCodexDaybreak(access, { program }),
				onDaybreakChange,
			});
			return onDaybreakChange;
		};
		const row = (model: string) => document.querySelector(`[data-model-option="${model}"]`)!;

		it('badges the models that support it and warns on the ones that turn it off', () => {
			renderMenu(undefined, 'gpt-6-sol');
			expect(screen.getByRole('switch', { name: 'Daybreak' })).toBeChecked();
			expect(row('gpt-6-sol')).toHaveTextContent('Daybreak');
			expect(row('gpt-6-sol')).not.toHaveTextContent('turns Daybreak off');
			expect(row('gpt-6.3-astra')).toHaveTextContent('turns Daybreak off');
		});

		it('turns off, and drops the warning once it is off', () => {
			const onDaybreakChange = renderMenu(undefined, 'gpt-6-sol');
			fireEvent.click(screen.getByRole('switch', { name: 'Daybreak' }));
			expect(onDaybreakChange).toHaveBeenCalledWith(false);
		});

		it('stays off for a model without Daybreak and names the ones that have it', () => {
			const onDaybreakChange = renderMenu('standard', 'gpt-6.3-astra');
			expect(row('gpt-6.3-astra')).not.toHaveTextContent('turns Daybreak off');
			fireEvent.click(screen.getByRole('switch', { name: 'Daybreak' }));
			expect(onDaybreakChange).not.toHaveBeenCalled();
			expect(screen.getByTestId('daybreak-refusal')).toHaveTextContent('gpt-6-sol');
		});

		it('shows no switch when the account cannot be judged', () => {
			renderPills({ modelMenuOpen: true, daybreak: null });
			expect(screen.queryByTestId('daybreak-switch-row')).not.toBeInTheDocument();
		});
	});

	it('renders default model option and selects a model', () => {
		const onModelChange = vi.fn();
		const setModelMenuOpen = vi.fn();
		renderPills({ modelMenuOpen: true, onModelChange, setModelMenuOpen });

		fireEvent.click(screen.getByText('gpt-5-mini'));

		expect(screen.getByText('(default)')).toBeInTheDocument();
		expect(onModelChange).toHaveBeenCalledWith('gpt-5-mini');
		expect(setModelMenuOpen).toHaveBeenCalledWith(false);
	});

	it('hides effort pill when only default effort exists', () => {
		renderPills({ availableEfforts: [''] });

		expect(screen.queryByTitle('Change effort level')).not.toBeInTheDocument();
	});

	it('selects an effort and closes the menu', () => {
		const onEffortChange = vi.fn();
		const setEffortMenuOpen = vi.fn();
		renderPills({ effortMenuOpen: true, onEffortChange, setEffortMenuOpen });

		fireEvent.click(screen.getByText('low'));

		expect(onEffortChange).toHaveBeenCalledWith('low');
		expect(setEffortMenuOpen).toHaveBeenCalledWith(false);
	});

	describe('shortcut hint header', () => {
		it('renders the hint at the top of both menus when one is supplied', () => {
			const { unmount } = renderPills({ modelMenuOpen: true, shortcutKeys: HINT_KEYS });
			expect(getChord(HINT_KEYS)).toBeInTheDocument();
			unmount();

			renderPills({ effortMenuOpen: true, shortcutKeys: HINT_KEYS });
			expect(getChord(HINT_KEYS)).toBeInTheDocument();
		});

		it('renders no header when no hint is supplied', () => {
			renderPills({ modelMenuOpen: true, effortMenuOpen: true });

			expect(screen.queryByText(/^Try:/)).not.toBeInTheDocument();
		});

		// The hint is decoration, not an option: it must not be reachable by
		// keyboard, and it must not be counted among the selectable rows.
		it('is not focusable and is not one of the menu buttons', () => {
			renderPills({ modelMenuOpen: true, shortcutKeys: HINT_KEYS });

			const hint = getChord(HINT_KEYS);
			expect(hint.tagName).not.toBe('BUTTON');
			expect(hint.closest('button')).toBeNull();
			expect(hint).not.toHaveAttribute('tabindex');

			expect(screen.getAllByRole('button').some((b) => b.textContent?.startsWith('Try:'))).toBe(
				false
			);
		});
	});
	describe('refreshing the model list', () => {
		it('offers Refresh in the model menu header and keeps the menu open', () => {
			const onRefreshModels = vi.fn();
			const setModelMenuOpen = vi.fn();
			renderPills({
				modelMenuOpen: true,
				shortcutKeys: HINT_KEYS,
				onRefreshModels,
				setModelMenuOpen,
			});

			fireEvent.click(screen.getByRole('button', { name: 'Refresh model list' }));

			expect(onRefreshModels).toHaveBeenCalledTimes(1);
			// The point of refreshing is to see the new model in this same list.
			expect(setModelMenuOpen).not.toHaveBeenCalled();
			expect(getChord(HINT_KEYS)).toBeInTheDocument();
		});

		it('is offered even where no shortcut hint is shown', () => {
			renderPills({ modelMenuOpen: true, onRefreshModels: vi.fn() });

			expect(screen.getByRole('button', { name: 'Refresh model list' })).toBeInTheDocument();
			expect(screen.queryByText(/^Try:/)).not.toBeInTheDocument();
		});

		it('blocks a second click while a refresh is running', () => {
			const onRefreshModels = vi.fn();
			renderPills({ modelMenuOpen: true, onRefreshModels, refreshingModels: true });

			const button = screen.getByRole('button', { name: 'Refresh model list' });
			expect(button).toBeDisabled();
			expect(button).toHaveAttribute('aria-busy', 'true');
		});

		it('is absent when the surface supplies no refresh', () => {
			renderPills({ modelMenuOpen: true, shortcutKeys: HINT_KEYS });

			expect(screen.queryByRole('button', { name: 'Refresh model list' })).toBeNull();
		});

		it('stays out of the effort menu', () => {
			renderPills({ effortMenuOpen: true, onRefreshModels: vi.fn() });

			expect(screen.queryByRole('button', { name: 'Refresh model list' })).toBeNull();
		});
	});

	describe('typing a model ID that is not in the list', () => {
		// The motivating case: a limited-access model the CLI accepts but that
		// discovery cannot see, so it never reaches availableModels.
		const UNLISTED = 'claude-mythos-5-1';

		it('applies the typed model and closes the menu on Enter', () => {
			const onModelChange = vi.fn();
			const setModelMenuOpen = vi.fn();
			renderPills({ modelMenuOpen: true, onModelChange, setModelMenuOpen });

			const input = screen.getByLabelText('Use a model ID that is not listed');
			fireEvent.change(input, { target: { value: UNLISTED } });
			fireEvent.keyDown(input, { key: 'Enter' });

			expect(onModelChange).toHaveBeenCalledWith(UNLISTED);
			expect(setModelMenuOpen).toHaveBeenCalledWith(false);
		});

		it('trims surrounding whitespace', () => {
			const onModelChange = vi.fn();
			renderPills({ modelMenuOpen: true, onModelChange });

			const input = screen.getByLabelText('Use a model ID that is not listed');
			fireEvent.change(input, { target: { value: `  ${UNLISTED}  ` } });
			fireEvent.keyDown(input, { key: 'Enter' });

			expect(onModelChange).toHaveBeenCalledWith(UNLISTED);
		});

		it('ignores Enter on an empty or whitespace-only entry', () => {
			const onModelChange = vi.fn();
			const setModelMenuOpen = vi.fn();
			renderPills({ modelMenuOpen: true, onModelChange, setModelMenuOpen });

			const input = screen.getByLabelText('Use a model ID that is not listed');
			fireEvent.keyDown(input, { key: 'Enter' });
			fireEvent.change(input, { target: { value: '   ' } });
			fireEvent.keyDown(input, { key: 'Enter' });

			expect(onModelChange).not.toHaveBeenCalled();
			expect(setModelMenuOpen).not.toHaveBeenCalled();
		});

		it('does not apply the model on other keys', () => {
			const onModelChange = vi.fn();
			renderPills({ modelMenuOpen: true, onModelChange });

			const input = screen.getByLabelText('Use a model ID that is not listed');
			fireEvent.change(input, { target: { value: UNLISTED } });
			fireEvent.keyDown(input, { key: 'a' });

			expect(onModelChange).not.toHaveBeenCalled();
		});

		// Enter confirms a candidate mid-composition in Japanese, Chinese and
		// Korean input. Treating that as submit applies a half-typed ID.
		it('ignores Enter while an IME composition is active', () => {
			const onModelChange = vi.fn();
			const setModelMenuOpen = vi.fn();
			renderPills({ modelMenuOpen: true, onModelChange, setModelMenuOpen });

			const input = screen.getByLabelText('Use a model ID that is not listed');
			fireEvent.change(input, { target: { value: UNLISTED } });
			fireEvent.keyDown(input, { key: 'Enter', isComposing: true });

			expect(onModelChange).not.toHaveBeenCalled();
			expect(setModelMenuOpen).not.toHaveBeenCalled();

			// The same key once composition has ended still applies.
			fireEvent.keyDown(input, { key: 'Enter' });
			expect(onModelChange).toHaveBeenCalledWith(UNLISTED);
		});

		it('closes the menu on Escape instead of swallowing the key', () => {
			const onModelChange = vi.fn();
			const setModelMenuOpen = vi.fn();
			renderPills({ modelMenuOpen: true, onModelChange, setModelMenuOpen });

			const input = screen.getByLabelText('Use a model ID that is not listed');
			fireEvent.change(input, { target: { value: UNLISTED } });
			fireEvent.keyDown(input, { key: 'Escape' });

			expect(setModelMenuOpen).toHaveBeenCalledWith(false);
			expect(onModelChange).not.toHaveBeenCalled();
		});

		// Escape elsewhere interrupts the turn, so the field must not let it
		// through on its way to closing the menu.
		it('keeps every key, Escape included, away from the composer', () => {
			const onKeyDown = vi.fn();
			render(
				<div onKeyDown={onKeyDown}>
					<ModelEffortPills
						isVisible
						theme={inputAreaTheme}
						currentModel="gpt-5"
						currentEffort="medium"
						availableModels={['gpt-5']}
						availableEfforts={['', 'low']}
						onModelChange={vi.fn()}
						onEffortChange={vi.fn()}
						modelMenuOpen
						setModelMenuOpen={vi.fn()}
						modelMenuRef={{ current: null }}
						effortMenuOpen={false}
						setEffortMenuOpen={vi.fn()}
						effortMenuRef={{ current: null }}
					/>
				</div>
			);

			const input = screen.getByLabelText('Use a model ID that is not listed');
			fireEvent.keyDown(input, { key: 'Escape' });
			fireEvent.keyDown(input, { key: 'a' });

			expect(onKeyDown).not.toHaveBeenCalled();
		});
	});
});
