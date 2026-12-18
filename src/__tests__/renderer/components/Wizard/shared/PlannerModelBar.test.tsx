import React from 'react';
import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { mockTheme } from '../../../../helpers/mockTheme';
import { PlannerModelBar } from '../../../../../renderer/components/Wizard/shared/PlannerModelBar';
import { LayerStackProvider } from '../../../../../renderer/contexts/LayerStackContext';
import { useModelEffortMenus } from '../../../../../renderer/components/InputArea/hooks/useModelEffortMenus';

function BarWithPicker({
	models,
	effectiveModel,
	onSelectModel,
	onRefreshModels,
}: {
	models: string[];
	effectiveModel: string | null;
	onSelectModel: (model: string) => void;
	onRefreshModels?: () => void;
}) {
	const menus = useModelEffortMenus();
	return (
		<PlannerModelBar
			theme={mockTheme}
			selectedAgent="codex"
			effectiveModel={effectiveModel}
			topTierModel={null}
			modelPicker={{
				availableModels: models,
				onSelectModel: (model) => {
					onSelectModel(model);
					menus.setModelMenuOpen(false);
				},
				onRefreshModels,
				menus,
			}}
		/>
	);
}

function renderWithPicker(props: Parameters<typeof BarWithPicker>[0]) {
	return render(
		<LayerStackProvider>
			<BarWithPicker {...props} />
		</LayerStackProvider>
	);
}

describe('PlannerModelBar', () => {
	it('names the model the wizard is about to plan with', () => {
		render(
			<PlannerModelBar
				theme={mockTheme}
				selectedAgent="claude-code"
				effectiveModel="sonnet"
				topTierModel="opus"
			/>
		);

		expect(screen.getByText('Claude')).toBeInTheDocument();
		expect(screen.getByText('sonnet')).toBeInTheDocument();
	});

	it('says so plainly when no model can be named', () => {
		render(
			<PlannerModelBar
				theme={mockTheme}
				selectedAgent="opencode"
				effectiveModel={null}
				topTierModel={null}
			/>
		);

		expect(screen.getByText(/its configured model/)).toBeInTheDocument();
	});

	it('offers the top tier only when a handler is wired and it differs', () => {
		const onUseTopTier = vi.fn();
		const { rerender } = render(
			<PlannerModelBar
				theme={mockTheme}
				selectedAgent="claude-code"
				effectiveModel="sonnet"
				topTierModel="opus"
				onUseTopTier={onUseTopTier}
			/>
		);

		fireEvent.click(screen.getByText('Use opus'));
		expect(onUseTopTier).toHaveBeenCalled();

		// Already on the top tier: nothing left to offer.
		rerender(
			<PlannerModelBar
				theme={mockTheme}
				selectedAgent="claude-code"
				effectiveModel="opus"
				topTierModel="opus"
				onUseTopTier={onUseTopTier}
			/>
		);
		expect(screen.queryByText('Use opus')).not.toBeInTheDocument();
	});

	it('renders read-only during generation', () => {
		render(
			<PlannerModelBar
				theme={mockTheme}
				selectedAgent="claude-code"
				effectiveModel="opus"
				topTierModel={null}
			/>
		);

		expect(screen.queryByRole('button')).not.toBeInTheDocument();
	});

	it('lets the user drop back to the agent default', () => {
		const onUseAgentDefault = vi.fn();
		render(
			<PlannerModelBar
				theme={mockTheme}
				selectedAgent="claude-code"
				effectiveModel="opus"
				topTierModel="opus"
				isOverridden
				onUseAgentDefault={onUseAgentDefault}
			/>
		);

		fireEvent.click(screen.getByText('Reset'));
		expect(onUseAgentDefault).toHaveBeenCalled();
	});

	describe('model picker (#2346)', () => {
		it('makes the model name a dropdown of every model the provider offers', () => {
			const onSelectModel = vi.fn();
			renderWithPicker({
				models: ['gpt-6.1-sol', 'gpt-6.1-mini'],
				effectiveModel: 'gpt-6.1-sol',
				onSelectModel,
			});

			fireEvent.click(screen.getByRole('button', { name: 'gpt-6.1-sol' }));
			fireEvent.click(screen.getByRole('button', { name: 'gpt-6.1-mini' }));
			expect(onSelectModel).toHaveBeenCalledWith('gpt-6.1-mini');
			expect(screen.queryByRole('button', { name: '(default)' })).not.toBeInTheDocument();
		});

		it('offers the agent default as a row', () => {
			const onSelectModel = vi.fn();
			renderWithPicker({ models: ['a', 'b'], effectiveModel: 'a', onSelectModel });

			fireEvent.click(screen.getByRole('button', { name: 'a' }));
			fireEvent.click(screen.getByRole('button', { name: '(default)' }));
			expect(onSelectModel).toHaveBeenCalledWith('');
		});

		it('closes on Escape without leaving the wizard', () => {
			renderWithPicker({ models: ['a', 'b'], effectiveModel: 'a', onSelectModel: vi.fn() });

			fireEvent.click(screen.getByRole('button', { name: 'a' }));
			expect(screen.getByRole('button', { name: 'b' })).toBeInTheDocument();
			fireEvent.keyDown(window, { key: 'Escape' });
			expect(screen.queryByRole('button', { name: 'b' })).not.toBeInTheDocument();
		});

		it('hands focus back to where it was when the dropdown closes', async () => {
			renderWithPicker({ models: ['a', 'b'], effectiveModel: 'a', onSelectModel: vi.fn() });
			const pill = screen.getByRole('button', { name: 'a' });
			pill.focus();

			fireEvent.click(pill);
			const current = screen.getAllByRole('button', { name: 'a' })[1];
			await vi.waitFor(() => expect(current).toHaveFocus());
			fireEvent.keyDown(window, { key: 'Escape' });

			await vi.waitFor(() => expect(pill).toHaveFocus());
		});

		it('walks the list with the arrow keys', async () => {
			renderWithPicker({ models: ['a', 'b', 'c'], effectiveModel: 'b', onSelectModel: vi.fn() });

			fireEvent.click(screen.getByRole('button', { name: 'b' }));
			const current = screen.getAllByRole('button', { name: 'b' })[1];
			await vi.waitFor(() => expect(current).toHaveFocus());
			fireEvent.keyDown(current, { key: 'ArrowDown' });
			expect(screen.getByRole('button', { name: 'c' })).toHaveFocus();
			fireEvent.keyDown(screen.getByRole('button', { name: 'c' }), { key: 'ArrowDown' });
			expect(screen.getByRole('button', { name: '(default)' })).toHaveFocus();
		});

		it('keeps the default row, Refresh, and a typed model ID when discovery lists nothing', () => {
			const onSelectModel = vi.fn();
			const onRefreshModels = vi.fn();
			renderWithPicker({
				models: [],
				effectiveModel: 'gpt-6.1-sol',
				onSelectModel,
				onRefreshModels,
			});

			fireEvent.click(screen.getByRole('button', { name: 'gpt-6.1-sol' }));
			expect(screen.getByRole('button', { name: '(default)' })).toBeInTheDocument();

			fireEvent.click(screen.getByRole('button', { name: 'Refresh model list' }));
			expect(onRefreshModels).toHaveBeenCalled();

			const typed = screen.getByLabelText('Use a model ID that is not listed');
			fireEvent.change(typed, { target: { value: 'remote-only-model' } });
			fireEvent.keyDown(typed, { key: 'Enter' });
			expect(onSelectModel).toHaveBeenCalledWith('remote-only-model');
		});
	});
});
