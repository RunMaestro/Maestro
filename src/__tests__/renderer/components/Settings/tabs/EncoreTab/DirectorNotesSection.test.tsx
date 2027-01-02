/**
 * @file DirectorNotesSection.test.tsx
 * @description Who writes the Director's Notes synopsis: a provider agent (the
 * default, unchanged) or a local model, one or the other. The model picker
 * writes the `directors-notes` Local Models assignment, never a second setting.
 */

import React from 'react';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../../../../../renderer/components/Settings/tabs/EncoreTab/hooks', () => ({
	useDirectorNotesAgentState: () => ({
		agentConfiguration: {
			detectedAgents: [{ id: 'claude-code' }],
			isDetecting: false,
			isConfigExpanded: false,
			toggleConfigExpanded: vi.fn(),
			hasCustomization: false,
		},
		availableTiles: [{ id: 'claude-code', name: 'Claude Code' }],
		selectedAgentConfig: null,
		selectedTile: null,
		handleAgentChange: vi.fn(),
	}),
}));

import { DirectorNotesSection } from '../../../../../../renderer/components/Settings/tabs/EncoreTab/components/DirectorNotesSection';
import { CHOOSE_MODEL_LABEL } from '../../../../../../renderer/components/Settings/tabs/LocalModelsTab/TaskModelPicker';
import { useSettingsStore } from '../../../../../../renderer/stores/settingsStore';
import type { DirectorNotesSettings } from '../../../../../../renderer/types';
import { QWEN3_1_7B_ID, getLocalModel } from '../../../../../../shared/local-models/model-catalog';
import { DEFAULT_MODEL_MAP } from '../../../../../../shared/local-models/model-map';
import { mockTheme } from '../../../../../helpers/mockTheme';

const BASE: DirectorNotesSettings = {
	provider: 'claude-code',
	autoSelectProvider: true,
	defaultLookbackDays: 7,
	defaultMode: 'rich',
};

function installed(id: string) {
	const entry = getLocalModel(id)!;
	return {
		entry,
		status: { id, status: 'installed', manifest: {}, bytesOnDisk: entry.bytes },
		installPaths: [],
	};
}

function mount(settings: Partial<DirectorNotesSettings> = {}) {
	useSettingsStore.setState({ directorNotesSettings: { ...BASE, ...settings } });
	render(<DirectorNotesSection theme={mockTheme} isOpen />);
}

beforeEach(() => {
	vi.mocked(window.maestro.localModels.list).mockReset().mockResolvedValue([]);
	vi.mocked(window.maestro.localModels.taskReadiness).mockReset().mockResolvedValue([]);
	useSettingsStore.setState({
		localModelAssignments: {},
		localModelEndpoints: [],
		modelMap: DEFAULT_MODEL_MAP,
	});
});

describe('DirectorNotesSection synopsis writer', () => {
	it('keeps the agent as the default writer, with the provider controls and no model picker', () => {
		mount();
		const options = within(screen.getByTestId('director-notes-synopsis-source')).getAllByRole(
			'radio'
		);
		expect(options.map((option) => option.textContent)).toEqual(['Agent', 'Local model']);
		expect(options[0].getAttribute('aria-checked')).toBe('true');
		expect(screen.getByText('Use the first available provider')).toBeTruthy();
		expect(screen.queryByLabelText('Synopsis model')).toBeNull();
	});

	it('switching to a local model stores the source and swaps the provider controls for the model picker', () => {
		mount();
		fireEvent.click(screen.getByTestId('director-notes-synopsis-source-local'));
		expect(useSettingsStore.getState().directorNotesSettings.source).toBe('local');
		expect(screen.getByLabelText('Synopsis model')).toBeTruthy();
		expect(screen.queryByText('Use the first available provider')).toBeNull();
	});

	it('lists installed models, and a pick writes the directors-notes assignment', async () => {
		vi.mocked(window.maestro.localModels.list).mockResolvedValue([
			installed(QWEN3_1_7B_ID),
		] as never);
		mount({ source: 'local' });
		const select = screen.getByLabelText('Synopsis model') as HTMLSelectElement;
		const model = getLocalModel(QWEN3_1_7B_ID)!.displayName;
		await waitFor(() =>
			expect(
				within(select)
					.getAllByRole('option')
					.map((o) => o.textContent)
			).toContain(model)
		);
		expect(within(select).getAllByRole('option')[0].textContent).toBe(CHOOSE_MODEL_LABEL);

		fireEvent.change(select, { target: { value: `local:${QWEN3_1_7B_ID}` } });
		expect(useSettingsStore.getState().localModelAssignments).toEqual({
			'directors-notes': { type: 'local', modelId: QWEN3_1_7B_ID },
		});
		expect(window.maestro.localModels.taskReadiness).toHaveBeenCalledWith('directors-notes');
	});
});
