/**
 * The Maestro Pool card: it writes the pool setting the CLI also writes, shows
 * what each machine answered, and asks no machine while the pool is not in use.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';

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
import type { ModelPoolHookState } from '../../../../../renderer/hooks/localModels';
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

beforeEach(() => {
	runtime.web = false;
	useSettingsStore.setState({
		localModelsPool: { share: false, members: [] },
		localModelsHoldOnBattery: true,
	});
	vi.mocked(window.maestro.localModels.pool.report).mockClear();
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
		render(<LocalModelsPoolSection theme={theme} />);
		expect(window.maestro.localModels.pool.report).not.toHaveBeenCalled();
		await act(async () => {
			fireEvent.click(screen.getByLabelText("Share this computer's models"));
		});
		expect(useSettingsStore.getState().localModelsPool.share).toBe(true);
		await waitFor(() => expect(window.maestro.localModels.pool.report).toHaveBeenCalled());
	});
});
