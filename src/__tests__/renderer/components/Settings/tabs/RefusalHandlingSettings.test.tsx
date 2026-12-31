/**
 * Tests for RefusalHandlingSettings: the switch and its choices, and that the list of
 * Refusal models saves only what a refused message can be asked on, in the order shown.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { RefusalHandlingSettings } from '../../../../../renderer/components/Settings/tabs/LocalModelsTab/RefusalHandlingSettings';
import { useLocalModelEndpoints, useLocalModels } from '../../../../../renderer/hooks/localModels';
import { useSettingsStore } from '../../../../../renderer/stores/settingsStore';
import { DEFAULT_MODEL_MAP, type ModelMapSlot } from '../../../../../shared/local-models/model-map';
import { mockTheme } from '../../../../helpers/mockTheme';

const CODEX = { type: 'provider', agentId: 'codex' } as const;
const SONNET = { type: 'provider', agentId: 'claude-code', modelId: 'sonnet' } as const;

function Harness() {
	const models = useLocalModels();
	const endpoints = useLocalModelEndpoints();
	return <RefusalHandlingSettings theme={mockTheme} models={models} endpoints={endpoints} />;
}

const saved = () => useSettingsStore.getState().modelMap.refusal;

async function show(...refusal: ModelMapSlot[]) {
	useSettingsStore.setState({ modelMap: { ...DEFAULT_MODEL_MAP, refusal } });
	render(<Harness />);
	fireEvent.click(screen.getByRole('button', { name: 'Add model' }));
	await waitFor(() => expect(within(row(refusal.length + 1)).getByText('Codex')).toBeTruthy());
}

const row = (position: number) => screen.getByTestId(`refusal-model-${position}`);
const source = (position: number) =>
	document.getElementById(`refusal-model-${position}-select`) as HTMLSelectElement;

beforeEach(() => {
	useSettingsStore.setState({
		refusalSideStepEnabled: true,
		refusalSideStepContext: 'auto',
		refusalDeclinedStep: 'offer',
	});
	vi.mocked(window.maestro.agents.detect).mockResolvedValue([
		{ id: 'claude-code', name: 'Claude Code', available: true },
		{ id: 'codex', name: 'Codex', available: true },
	] as never);
});

describe('the switch and its choices', () => {
	it('shows the choices and the missing model only while it is on', () => {
		useSettingsStore.setState({ refusalSideStepEnabled: false, modelMap: DEFAULT_MODEL_MAP });
		render(<Harness />);
		expect(screen.queryByLabelText('What the models get')).toBeNull();
		expect(screen.queryByText(/Nothing happens until/)).toBeNull();

		fireEvent.click(screen.getByRole('switch', { name: 'Side-step refusals' }));
		expect(useSettingsStore.getState().refusalSideStepEnabled).toBe(true);
		expect(screen.getByText(/Nothing happens until you add/)).toBeInTheDocument();

		fireEvent.change(screen.getByLabelText('What the models get'), {
			target: { value: 'relevant' },
		});
		fireEvent.change(screen.getByLabelText('When a reply declines one step'), {
			target: { value: 'ask' },
		});
		expect(useSettingsStore.getState()).toMatchObject({
			refusalSideStepContext: 'relevant',
			refusalDeclinedStep: 'ask',
		});
	});
});

describe('the Refusal models', () => {
	it('saves a new row once a model is picked', async () => {
		await show(SONNET);
		expect(saved()).toEqual([SONNET]);
		fireEvent.change(source(2), { target: { value: 'provider:codex' } });
		expect(saved()).toEqual([SONNET, CODEX]);
	});

	it('does not save a model twice, and says so on the row', async () => {
		await show(CODEX);
		fireEvent.change(source(2), { target: { value: 'provider:codex' } });
		expect(within(row(2)).getByText(/already in the list/)).toBeInTheDocument();
		expect(saved()).toEqual([CODEX]);
	});

	it('removes a row, and drops a new one without a save', async () => {
		await show(SONNET, CODEX);
		fireEvent.click(screen.getByRole('button', { name: 'Remove Refusal model 3' }));
		expect(screen.queryByTestId('refusal-model-3')).toBeNull();
		fireEvent.click(screen.getByRole('button', { name: 'Remove Refusal model 1' }));
		expect(saved()).toEqual([CODEX]);
	});

	it('saves the order a row is dragged to', async () => {
		await show(SONNET, CODEX);
		const dataTransfer = { effectAllowed: '', dropEffect: '' };
		fireEvent.dragStart(screen.getByTestId('refusal-model-1-grip'), { dataTransfer });
		// jsdom gives every row a height of zero, so any point is in its lower half.
		fireEvent.dragOver(row(2), { dataTransfer, clientY: 5 });
		fireEvent.drop(row(2), { dataTransfer });
		expect(saved()).toEqual([CODEX, SONNET]);
	});
});
