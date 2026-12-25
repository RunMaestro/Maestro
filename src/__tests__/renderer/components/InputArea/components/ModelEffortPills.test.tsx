import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createRef } from 'react';
import { render, screen } from '@testing-library/react';
import { ModelEffortPills } from '../../../../../renderer/components/InputArea/components/ModelEffortPills';
import { useSettingsStore } from '../../../../../renderer/stores/settingsStore';
import { mockTheme } from '../../../../helpers/mockTheme';

const renderPills = (props: Partial<React.ComponentProps<typeof ModelEffortPills>>) =>
	render(
		<ModelEffortPills
			isVisible
			theme={mockTheme}
			provider="claude-code"
			providerShownBeside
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
		expect(pills()).toEqual(['Model: CLI default', 'Effort: CLI default']);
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
