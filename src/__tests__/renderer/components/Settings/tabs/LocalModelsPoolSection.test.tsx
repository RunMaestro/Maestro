/**
 * The Maestro Pool card: it changes this computer's pool settings, shows
 * what each machine answered, and asks no machine while the pool is not in use.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, renderHook, screen, waitFor } from '@testing-library/react';

const runtime = vi.hoisted(() => ({ web: false }));
vi.mock('../../../../../renderer/utils/runtimeContext', async (importOriginal) => ({
	...(await importOriginal<typeof import('../../../../../renderer/utils/runtimeContext')>()),
	isWebDesktop: () => runtime.web,
}));

import type { Theme } from '../../../../../renderer/types';
import {
	LocalModelsPoolCard,
	LocalModelsPoolSection,
	poolMemberLine,
} from '../../../../../renderer/components/Settings/tabs/LocalModelsTab/LocalModelsPoolSection';
import { usePoolModels, type ModelPoolHookState } from '../../../../../renderer/hooks/localModels';
import { clearCachedResources } from '../../../../../renderer/hooks/utils/useCachedResource';
import type { PoolSettings, PoolSettingsChange } from '../../../../../shared/local-models/pool';
import { useSettingsStore } from '../../../../../renderer/stores/settingsStore';

const theme = {
	colors: { textMain: '#fff', border: '#333', accent: '#a78bfa' },
} as unknown as Theme;

function pool(overrides: Partial<ModelPoolHookState> = {}): ModelPoolHookState {
	return {
		settings: { share: false, members: [] },
		report: null,
		loading: false,
		error: null,
		refresh: vi.fn(async () => {}),
		setShare: vi.fn(),
		setMember: vi.fn(),
		...overrides,
	};
}

const REMOTES = new Map([
	['r1', 'studio'],
	['r2', 'attic'],
]);

/** What the desktop keeps. */
let desktop: PoolSettings;

beforeEach(() => {
	runtime.web = false;
	useSettingsStore.setState({
		localModelsHoldOnBattery: true,
	});
	clearCachedResources();
	desktop = { share: false, members: [] };
	const { pool: api } = window.maestro.localModels;
	const listeners = new Set<(settings: PoolSettings) => void>();
	vi.mocked(api.report).mockClear();
	vi.mocked(api.settings).mockImplementation(async () => desktop);
	vi.mocked(api.onChanged).mockImplementation((listener) => {
		listeners.add(listener);
		return () => listeners.delete(listener);
	});
	vi.mocked(api.set).mockImplementation(async (change: PoolSettingsChange) => {
		desktop = { ...desktop, share: change.share ?? desktop.share };
		for (const listener of listeners) listener(desktop);
		return desktop;
	});
});

describe('poolMemberLine', () => {
	it('says what a machine offers, or why it does not', () => {
		const member = { remoteId: 'r1', name: 'studio', models: [] };
		expect(poolMemberLine(undefined, true)).toBe('Asking...');
		expect(poolMemberLine({ ...member, state: 'on-battery' }, false)).toBe('On battery');
		expect(poolMemberLine({ ...member, state: 'offline', detail: 'no route' }, false)).toBe(
			'Not connected: no route'
		);
		expect(
			poolMemberLine(
				{ ...member, state: 'ready', models: [{ id: 'q', name: 'Q', loaded: false }] },
				false
			)
		).toBe('Ready: 1 shared model');
	});
});

describe('LocalModelsPoolCard', () => {
	it('shows who shares with whom read-only in a browser', () => {
		runtime.web = true;
		const state = pool({ settings: { share: false, members: ['r1'] } });
		render(<LocalModelsPoolCard theme={theme} pool={state} remotes={REMOTES} />);
		fireEvent.click(screen.getByLabelText("Share this computer's models"));
		fireEvent.click(screen.getByLabelText('Ask attic'));
		expect(state.setShare).not.toHaveBeenCalled();
		expect(state.setMember).not.toHaveBeenCalled();
	});

	it('adds the machine whose switch was pressed', () => {
		const state = pool({ settings: { share: false, members: ['r1'] } });
		render(<LocalModelsPoolCard theme={theme} pool={state} remotes={REMOTES} />);
		fireEvent.click(screen.getByLabelText('Ask attic'));
		expect(state.setMember).toHaveBeenCalledWith('r2', true);
		fireEvent.click(screen.getByLabelText('Ask studio'));
		expect(state.setMember).toHaveBeenCalledWith('r1', false);
	});
});

describe('LocalModelsPoolSection', () => {
	it('asks no machine until the pool is in use, then reads the report', async () => {
		await act(async () => {
			render(<LocalModelsPoolSection theme={theme} />);
		});
		expect(window.maestro.localModels.pool.report).not.toHaveBeenCalled();
		await act(async () => {
			fireEvent.click(screen.getByLabelText("Share this computer's models"));
		});
		expect(desktop.share).toBe(true);
		await waitFor(() => expect(window.maestro.localModels.pool.report).toHaveBeenCalled());
	});

	it('gives the pickers the new model list on Check again', async () => {
		desktop = { share: false, members: ['r1'] };
		const report = vi.mocked(window.maestro.localModels.pool.report);
		const empty = await report();
		const picker = renderHook(() => usePoolModels());
		render(<LocalModelsPoolSection theme={theme} />);
		await waitFor(() => expect(screen.getByTestId('model-pool-refresh')).toBeEnabled());
		expect(picker.result.current).toEqual([]);

		const there = { id: 'qwen', name: 'Qwen', kind: 'text-gen' as const, members: ['studio'] };
		report.mockResolvedValueOnce({
			...empty,
			models: [
				{ ...there, here: false },
				{ ...there, id: 'both', here: true },
			],
		});
		fireEvent.click(screen.getByTestId('model-pool-refresh'));
		await waitFor(() => expect(picker.result.current.map(({ id }) => id)).toEqual(['qwen']));
	});
});
