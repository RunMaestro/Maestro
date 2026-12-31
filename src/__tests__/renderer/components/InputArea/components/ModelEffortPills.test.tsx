import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createRef } from 'react';
import { fireEvent, render, screen } from '@testing-library/react';
import { ModelEffortPills } from '../../../../../renderer/components/InputArea/components/ModelEffortPills';
import { useSettingsStore } from '../../../../../renderer/stores/settingsStore';
import { mockTheme } from '../../../../helpers/mockTheme';

const renderPills = (props: Partial<React.ComponentProps<typeof ModelEffortPills>>) =>
	render(
		<ModelEffortPills
			isVisible
			theme={mockTheme}
			provider="claude-code"
			availableModels={['opus', 'sonnet']}
			availableEfforts={['', 'high']}
			onModelChange={vi.fn()}
			onEffortChange={vi.fn()}
			modelMenuOpen={false}
			setModelMenuOpen={vi.fn()}
			modelMenuRef={createRef<HTMLDivElement>() as React.RefObject<HTMLDivElement>}
			effortMenuOpen={false}
			setEffortMenuOpen={vi.fn()}
			effortMenuRef={createRef<HTMLDivElement>() as React.RefObject<HTMLDivElement>}
			{...props}
		/>
	);
const pills = () => screen.getAllByRole('button').map((button) => button.textContent);

describe('ModelEffortPills in Studio', () => {
	beforeEach(() => {
		useSettingsStore.setState((s) => ({ encoreFeatures: { ...s.encoreFeatures, studio: true } }));
	});

	it('says the CLI decides while nothing is known', () => {
		renderPills({});
		expect(pills()).toEqual(['Claude Code default', 'Effort: CLI default']);
	});

	it("reads the CLI's own defaults, even before it lists any models", () => {
		renderPills({ availableModels: [], cliDefaultModel: 'gpt-6-sol', cliDefaultEffort: 'high' });
		expect(pills()).toEqual(['gpt-6-sol', 'High effort']);
	});

	it('names the version an alias ran as, but not one from a different family', () => {
		const { unmount } = renderPills({
			currentModel: 'opus',
			lastReportedModel: 'claude-opus-4-5-20251101',
		});
		expect(pills()[0]).toBe('Opus 4.5');
		unmount();
		renderPills({ currentModel: 'sonnet', lastReportedModel: 'claude-opus-4-5-20251101' });
		expect(pills()[0]).toBe('Sonnet');
	});
});

describe('ModelEffortPills model menu', () => {
	beforeEach(() => {
		useSettingsStore.setState((s) => ({
			encoreFeatures: { ...s.encoreFeatures, studio: false },
			modalSizes: {},
		}));
	});

	const menu = () => screen.getByRole('menu', { name: 'Choose model' });

	it('opens at the size it was dragged to, and forgets it on a double-click', () => {
		const { unmount } = renderPills({ modelMenuOpen: true });
		expect(menu().style.width).toBe('340px');

		fireEvent.mouseDown(screen.getByTestId('model-menu-resize-e'), { clientX: 340, clientY: 0 });
		fireEvent.mouseMove(document, { clientX: 440, clientY: 0 });
		fireEvent.mouseUp(document);
		expect(useSettingsStore.getState().modalSizes['model-menu'].width).toBe(440);
		unmount();

		renderPills({ modelMenuOpen: true });
		expect(menu().style.width).toBe('440px');
		fireEvent.doubleClick(screen.getByTestId('model-menu-resize-e'));
		expect(menu().style.width).toBe('340px');
		expect(useSettingsStore.getState().modalSizes['model-menu']).toBeUndefined();
	});

	it('marks the models that support Daybreak and says nothing on the others', () => {
		renderPills({
			provider: 'codex',
			modelMenuOpen: true,
			availableModels: ['gpt-6-sol', 'gpt-6.3-astra'],
			daybreak: {
				on: true,
				models: ['gpt-6-sol', 'gpt-6.3-astra'],
				support: new Map([
					['gpt-6-sol', true],
					['gpt-6.3-astra', false],
				]),
				inheritedModel: 'gpt-6-sol',
				onProgram: undefined,
			},
		});
		expect(screen.getByTitle('gpt-6-sol').textContent).toBe('gpt-6-solDaybreak');
		expect(screen.getByTitle('gpt-6.3-astra').textContent).toBe('gpt-6.3-astra');
	});
});
