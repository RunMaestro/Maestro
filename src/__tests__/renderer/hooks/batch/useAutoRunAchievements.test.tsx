import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_BATCH_STATE } from '../../../../renderer/hooks/batch/batchReducer';
import { useBatchSelectors } from '../../../../renderer/hooks/batch/internal/useBatchSelectors';
import { useAutoRunAchievements } from '../../../../renderer/hooks/batch/useAutoRunAchievements';
import { applyAutoRunMirrorFrame } from '../../../../renderer/hooks/batch/useAutoRunStateMirror';
import { noteAutoRunCreditAccrued } from '../../../../renderer/services/leaderboard';
import { resetSystemSleepTracking } from '../../../../renderer/services/systemSleep';
import { useBatchStore } from '../../../../renderer/stores/batchStore';
import { useSessionStore } from '../../../../renderer/stores/sessionStore';
import { useSettingsStore } from '../../../../renderer/stores/settingsStore';
import { createMockSession } from '../../../helpers/mockSession';
import { resetStores } from '../../../helpers/resetStores';

vi.mock('../../../../renderer/services/leaderboard', () => ({
	noteAutoRunCreditAccrued: vi.fn().mockResolvedValue(undefined),
	submitLeaderboardTimeDelta: vi.fn().mockResolvedValue(undefined),
}));

function renderAchievements(isLifecycleOwner = true) {
	return renderHook(() => {
		const { activeBatchSessionIds } = useBatchSelectors();
		useAutoRunAchievements({ activeBatchSessionIds, isLifecycleOwner });
		return activeBatchSessionIds;
	});
}

describe('Auto Run achievement ownership', () => {
	beforeEach(() => {
		vi.useFakeTimers();
		vi.setSystemTime(new Date('2026-01-01T00:00:00Z'));
		vi.clearAllMocks();
		resetSystemSleepTracking();
		resetStores(useBatchStore, useSessionStore, useSettingsStore);
		useSettingsStore.setState({
			settingsLoaded: true,
			leaderboardRegistration: null,
			federationHostedAgents: true,
		});
		useSessionStore.setState({
			sessions: [
				createMockSession({
					id: 'remote',
					liftedTo: { peer: 'station', agentId: 'host-agent', stationRemoteId: 'r1', at: 1 },
				}),
			],
		});
	});

	afterEach(() => {
		cleanup();
		resetSystemSleepTracking();
		vi.restoreAllMocks();
		vi.useRealTimers();
	});

	it('shows a linked station run without crediting its time on this signed-out station', () => {
		applyAutoRunMirrorFrame('remote', { ...DEFAULT_BATCH_STATE, isRunning: true });
		const { result } = renderAchievements();
		expect(result.current).toEqual(['remote']);
		expect(useBatchStore.getState().batchRunStates.remote?.mirrored).toBe(true);

		act(() => vi.advanceTimersByTime(60_000));

		expect(useSettingsStore.getState().autoRunStats.cumulativeTimeMs).toBe(0);
		expect(noteAutoRunCreditAccrued).not.toHaveBeenCalled();
	});

	it.each([true, false])(
		'credits a locally owned run with lifecycle owner=%s',
		(isLifecycleOwner) => {
			useBatchStore.setState({
				batchRunStates: { local: { ...DEFAULT_BATCH_STATE, isRunning: true } },
			});
			renderAchievements(isLifecycleOwner);

			act(() => vi.advanceTimersByTime(60_000));

			expect(useSettingsStore.getState().autoRunStats.cumulativeTimeMs).toBe(60_000);
			expect(noteAutoRunCreditAccrued).toHaveBeenCalledExactlyOnceWith(60_000);
		}
	);

	it('credits only concurrent local runs while remote and paused runs stay visible', () => {
		useBatchStore.setState({
			batchRunStates: {
				local1: { ...DEFAULT_BATCH_STATE, isRunning: true },
				local2: { ...DEFAULT_BATCH_STATE, isRunning: true },
				paused: { ...DEFAULT_BATCH_STATE, isRunning: true, errorPaused: true },
			},
		});
		applyAutoRunMirrorFrame('remote', { ...DEFAULT_BATCH_STATE, isRunning: true });
		applyAutoRunMirrorFrame('remote2', { ...DEFAULT_BATCH_STATE, isRunning: true });
		const { result } = renderAchievements();
		expect(result.current).toHaveLength(4);
		expect(useBatchStore.getState().batchRunStates.paused?.isRunning).toBe(true);

		act(() => vi.advanceTimersByTime(60_000));

		expect(useSettingsStore.getState().autoRunStats.cumulativeTimeMs).toBe(120_000);
		expect(noteAutoRunCreditAccrued).toHaveBeenCalledExactlyOnceWith(120_000);
	});

	it('credits only owned spans across mirror transitions with the same displayed active IDs', () => {
		useBatchStore.setState({
			batchRunStates: { remote: { ...DEFAULT_BATCH_STATE, isRunning: true } },
		});
		const { result } = renderAchievements();
		act(() => vi.advanceTimersByTime(60_000));
		expect(useSettingsStore.getState().autoRunStats.cumulativeTimeMs).toBe(60_000);

		act(() => {
			useBatchStore.setState({ batchRunStates: {} });
			applyAutoRunMirrorFrame('remote', { ...DEFAULT_BATCH_STATE, isRunning: true });
		});
		expect(result.current).toEqual(['remote']);
		act(() => vi.advanceTimersByTime(60_000));

		expect(useSettingsStore.getState().autoRunStats.cumulativeTimeMs).toBe(60_000);
		expect(noteAutoRunCreditAccrued).toHaveBeenCalledExactlyOnceWith(60_000);

		act(() => {
			useBatchStore.setState({
				batchRunStates: { remote: { ...DEFAULT_BATCH_STATE, isRunning: true } },
			});
		});
		expect(result.current).toEqual(['remote']);
		act(() => vi.advanceTimersByTime(60_000));

		expect(useSettingsStore.getState().autoRunStats.cumulativeTimeMs).toBe(120_000);
		expect(noteAutoRunCreditAccrued).toHaveBeenCalledTimes(2);
		expect(noteAutoRunCreditAccrued).toHaveBeenLastCalledWith(60_000);
	});
});
