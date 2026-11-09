import { fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ModelEffortPills } from '../../../../../renderer/components/InputArea/components/ModelEffortPills';
import { inputAreaTheme } from '../_fixtures';
import { formatShortcutKeys } from '../../../../../renderer/utils/shortcutFormatter';
import { getShortcutKeys } from '../../../../helpers/shortcutKeys';
import { useSettingsStore } from '../../../../../renderer/stores/settingsStore';
import { resetStore } from '../../../../helpers/resetStores';

// Formatted through the real formatter rather than spelled out: the chord
// renders as '⌘X' on macOS and 'Ctrl+X' elsewhere, and hardcoding either makes
// the test pass on one platform's CI and fail on the other's.
const HINT_KEYS = ['Meta', 'x'];
const HINT_TEXT = `Try: ${formatShortcutKeys(HINT_KEYS)}`;
// The hint row: the chord is drawn as separate key caps, so find it by its keys.
const hintRow = () => getShortcutKeys(HINT_KEYS).closest('div') as HTMLElement;

describe('ModelEffortPills', () => {
	beforeEach(() => resetStore(useSettingsStore));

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

	it('names the provider default before a model has been reported in Studio', () => {
		useSettingsStore.setState((s) => ({ encoreFeatures: { ...s.encoreFeatures, studio: true } }));
		renderPills({ provider: 'claude-code', currentModel: '', currentEffort: '' });
		expect(screen.getByText('Claude Code default')).toBeInTheDocument();
		expect(screen.getByText('Default effort')).toBeInTheDocument();
	});

	it('shows the reported model without changing what the default menu selects', () => {
		useSettingsStore.setState((s) => ({ encoreFeatures: { ...s.encoreFeatures, studio: true } }));
		const onModelChange = vi.fn();
		renderPills({
			provider: 'claude-code',
			currentModel: '',
			lastReportedModel: 'claude-opus-4-5-20251101',
			modelMenuOpen: true,
			onModelChange,
		});
		expect(screen.getByText('Opus 4.5')).toBeInTheDocument();
		expect(screen.getByTitle('Change model: claude-opus-4-5-20251101')).toBeInTheDocument();
		fireEvent.click(screen.getByText('(default)'));
		expect(onModelChange).toHaveBeenCalledWith('');
	});

	it('prefers the configured model and effort over provider reports', () => {
		useSettingsStore.setState((s) => ({ encoreFeatures: { ...s.encoreFeatures, studio: true } }));
		renderPills({
			provider: 'claude-code',
			currentModel: 'sonnet',
			currentEffort: 'high',
			lastReportedModel: 'claude-opus-4-5-20251101',
		});
		expect(screen.getByText('sonnet')).toBeInTheDocument();
		expect(screen.getByText('high')).toBeInTheDocument();
		expect(screen.queryByText('Opus 4.5')).not.toBeInTheDocument();
	});

	it('leaves Classic default labels and tooltips unchanged even after a reported model', () => {
		renderPills({
			provider: 'claude-code',
			currentModel: '',
			currentEffort: '',
			lastReportedModel: 'claude-opus-4-5-20251101',
		});
		expect(screen.getAllByText('default')).toHaveLength(2);
		expect(screen.getByTitle('Change model')).toBeInTheDocument();
	});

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
			expect(hintRow()).toHaveTextContent(HINT_TEXT);
			unmount();

			renderPills({ effortMenuOpen: true, shortcutKeys: HINT_KEYS });
			expect(hintRow()).toHaveTextContent(HINT_TEXT);
		});

		it('renders no header when no hint is supplied', () => {
			renderPills({ modelMenuOpen: true, effortMenuOpen: true });

			expect(screen.queryByText(/^Try:/)).not.toBeInTheDocument();
		});

		// The hint is decoration, not an option: it must not be reachable by
		// keyboard, and it must not be counted among the selectable rows.
		it('is not focusable and is not one of the menu buttons', () => {
			renderPills({ modelMenuOpen: true, shortcutKeys: HINT_KEYS });

			const hint = hintRow();
			expect(hint).toHaveTextContent(HINT_TEXT);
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
			expect(hintRow()).toHaveTextContent(HINT_TEXT);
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
			// Safari reports the confirming Enter after compositionend, with keyCode 229.
			fireEvent.keyDown(input, { key: 'Enter', keyCode: 229 });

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
