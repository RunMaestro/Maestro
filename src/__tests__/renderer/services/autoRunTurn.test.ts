import { beforeEach, describe, expect, it, vi } from 'vitest';
import { recordingAutoRunTurns } from '../../../renderer/services/autoRunTurn';
import { DEFAULT_BATCH_STATE } from '../../../renderer/hooks/batch/batchReducer';
import { useBatchStore } from '../../../renderer/stores/batchStore';
import { useSessionStore } from '../../../renderer/stores/sessionStore';
import type { BatchRunState } from '../../../renderer/types';
import { createMockSession } from '../../helpers/mockSession';
import { resetAllStores } from '../../helpers/resetStores';

type Updater = (prev: Record<string, BatchRunState>) => Record<string, BatchRunState>;

const update = (_sessionId: string, updater: Updater) =>
	useBatchStore.setState((s) => ({ batchRunStates: updater(s.batchRunStates) }));
const recorded = () => useBatchStore.getState().batchRunStates.a1?.currentTurn;
const getConfig = vi.fn();

beforeEach(() => {
	resetAllStores();
	getConfig.mockReset().mockResolvedValue({ model: 'configured-model', effort: 'medium' });
	window.maestro.agents.getConfig = getConfig;
	useSessionStore.setState({
		sessions: [
			createMockSession({ id: 'a1', toolType: 'claude-code', customModel: 'agent-model' }),
		],
	});
	useBatchStore.setState({
		batchRunStates: { a1: { ...DEFAULT_BATCH_STATE, isRunning: true } },
	});
});

describe('recordingAutoRunTurns', () => {
	it('records each turn, so a hint that changes the settings mid-run shows', async () => {
		const spawn = vi.fn().mockResolvedValue({ success: true });
		const spawnTurn = recordingAutoRunTurns(spawn, update);

		await spawnTurn('a1', 'one', undefined, { modelOverride: 'big', effortOverride: 'high' });
		await vi.waitFor(() => expect(recorded()).toEqual({ model: 'big', effort: 'high' }), {
			interval: 5,
		});
		await spawnTurn('a1', 'two', '/wt', { modelOverride: 'small', effortOverride: 'low' });
		await vi.waitFor(() => expect(recorded()).toEqual({ model: 'small', effort: 'low' }), {
			interval: 5,
		});
		expect(spawn).toHaveBeenLastCalledWith('a1', 'two', '/wt', {
			modelOverride: 'small',
			effortOverride: 'low',
		});
	});

	it('falls back to the agent, then to the provider configuration', async () => {
		const spawnTurn = recordingAutoRunTurns(vi.fn().mockResolvedValue({ success: true }), update);
		await spawnTurn('a1', 'one');
		await vi.waitFor(() => expect(recorded()).toEqual({ model: 'agent-model', effort: 'medium' }), {
			interval: 5,
		});
	});

	it('still runs the turn when the configuration cannot be read', async () => {
		getConfig.mockRejectedValue(new Error('gone'));
		const spawnTurn = recordingAutoRunTurns(vi.fn().mockResolvedValue({ success: true }), update);
		await expect(spawnTurn('a1', 'one')).resolves.toEqual({ success: true });
		expect(recorded()).toBeUndefined();
	});
});
