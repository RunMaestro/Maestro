import { describe, expect, it } from 'vitest';
import { DEFAULT_CUE_SETTINGS, type ClearableCueSettingKey } from '../../../../../../shared/cue';
import {
	hydrateCueSettingsWithPendingClears,
	reconcileCueSettingsSaveResult,
	type PendingCueClearTokens,
} from '../../../../../../renderer/components/Settings/tabs/EncoreTab/hooks/useCueSettingsState';

describe('useCueSettingsState clear-token reconciliation', () => {
	it('retains pending clear tokens and reports error on partial or total root write failure', () => {
		const pending: PendingCueClearTokens = new Map<ClearableCueSettingKey, number>([
			['max_runs_per_hour', 1],
			['susfactor_fail_mode', 2],
		]);
		const dispatched = Array.from(pending.entries());

		const partial = reconcileCueSettingsSaveResult(pending, dispatched, {
			writtenRoots: ['/repo-a'],
			failedRoots: ['/repo-b'],
		});
		expect(partial).toBe('error');
		expect(pending.get('max_runs_per_hour')).toBe(1);
		expect(pending.get('susfactor_fail_mode')).toBe(2);

		const total = reconcileCueSettingsSaveResult(pending, dispatched, {
			writtenRoots: [],
			failedRoots: ['/repo-a', '/repo-b'],
		});
		expect(total).toBe('error');
		expect(pending.size).toBe(2);
	});

	it('acknowledges matching clear tokens only when every target root succeeds', () => {
		const pending: PendingCueClearTokens = new Map<ClearableCueSettingKey, number>([
			['max_runs_per_hour', 1],
			['max_chain_runs', 4],
		]);
		// Dispatched snapshot had token 1 for max_runs_per_hour and older token 2 for max_chain_runs.
		const dispatched: ReadonlyArray<readonly [ClearableCueSettingKey, number]> = [
			['max_runs_per_hour', 1],
			['max_chain_runs', 2],
		];

		const state = reconcileCueSettingsSaveResult(pending, dispatched, {
			writtenRoots: ['/repo-a', '/repo-b'],
			failedRoots: [],
		});
		expect(state).toBe('saved');
		expect(pending.has('max_runs_per_hour')).toBe(false);
		// Newer token 4 for max_chain_runs is preserved until its own save succeeds.
		expect(pending.get('max_chain_runs')).toBe(4);
	});

	it('reports no-targets when no cue.yaml roots exist and none failed', () => {
		const pending: PendingCueClearTokens = new Map<ClearableCueSettingKey, number>([
			['max_cost_usd_per_day', 3],
		]);
		const state = reconcileCueSettingsSaveResult(pending, Array.from(pending.entries()), {
			writtenRoots: [],
			failedRoots: [],
		});
		expect(state).toBe('no-targets');
		expect(pending.size).toBe(0);
	});

	it('preserves unacknowledged pending clears across Settings reopen hydration', () => {
		const pending: PendingCueClearTokens = new Map<ClearableCueSettingKey, number>([
			['max_runs_per_hour', 1],
			['susfactor_fail_mode', 2],
		]);

		const hydrated = hydrateCueSettingsWithPendingClears(
			{
				...DEFAULT_CUE_SETTINGS,
				timeout_minutes: 45,
				max_runs_per_hour: 120,
				max_chain_runs: 30,
				susfactor_fail_mode: 'open',
			},
			pending
		);

		// Pending clears stay untouched in the token map for the next retry/save.
		expect(pending.get('max_runs_per_hour')).toBe(1);
		expect(pending.get('susfactor_fail_mode')).toBe(2);
		// Hydrated settings reflect disk for other fields while keeping unacknowledged clears cleared.
		expect(hydrated.timeout_minutes).toBe(45);
		expect(hydrated.max_chain_runs).toBe(30);
		expect('max_runs_per_hour' in hydrated).toBe(false);
		expect('susfactor_fail_mode' in hydrated).toBe(false);
	});
});
