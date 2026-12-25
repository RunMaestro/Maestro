/**
 * Tests for src/renderer/services/autoDriveFilter.ts: when an agent is asked to
 * write its Auto Drive filter.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
	followAutoDriveInstructions,
	runRemoteAutoDriveFilterCommand,
} from '../../../renderer/services/autoDriveFilter';
import { useSessionStore } from '../../../renderer/stores/sessionStore';
import type { Session } from '../../../renderer/types';
import { createMockSession } from '../../helpers/mockSession';
import { createMockAITab } from '../../helpers/mockTab';

const { writeFilter, getFilter } = vi.mocked(window.maestro.autoDrive);

function setAgent(autoDrive: Session['autoDrive'], extra: Partial<Session> = {}) {
	useSessionStore.setState({
		sessions: [
			createMockSession({
				id: 'agent-1',
				autoDrive,
				aiTabs: [createMockAITab({ id: 'tab-1' })],
				...extra,
			}),
		],
	});
}

let stop = () => {};
beforeEach(() => {
	writeFilter.mockClear();
	getFilter.mockReset().mockResolvedValue({ writing: false });
});
afterEach(() => stop());

describe('followAutoDriveInstructions', () => {
	it('asks once per text, for what is there at the start and for each change', () => {
		setAgent({ enabled: true, instructions: 'Say yes' });
		stop = followAutoDriveInstructions();
		setAgent({ enabled: true, instructions: 'Say yes' }, { name: 'Renamed' });
		setAgent({ enabled: true, instructions: 'Say no' });
		expect(writeFilter.mock.calls.map(([request]) => request)).toEqual([
			expect.objectContaining({ agentId: 'agent-1', instructions: 'Say yes', replace: false }),
			expect.objectContaining({ agentId: 'agent-1', instructions: 'Say no', replace: false }),
		]);
	});

	it('asks nothing for an agent whose Auto Drive is off, until it is switched on', () => {
		setAgent({ enabled: false, instructions: 'Say yes' });
		stop = followAutoDriveInstructions();
		expect(writeFilter).not.toHaveBeenCalled();
		setAgent({ enabled: true, instructions: 'Say yes' });
		expect(writeFilter).toHaveBeenCalledTimes(1);
	});
});

describe('runRemoteAutoDriveFilterCommand', () => {
	it('reads the state, and writes another only when asked', async () => {
		setAgent({ enabled: true, instructions: 'Say yes' });
		await expect(
			runRemoteAutoDriveFilterCommand({ action: 'show', sessionId: 'agent-1' })
		).resolves.toEqual({
			success: true,
			enabled: true,
			instructions: 'Say yes',
			state: { writing: false },
		});
		expect(writeFilter).not.toHaveBeenCalled();
		await runRemoteAutoDriveFilterCommand({ action: 'regenerate', sessionId: 'agent-1' });
		expect(writeFilter).toHaveBeenCalledWith(expect.objectContaining({ replace: true }));
	});

	it('says so when the agent has no instructions', async () => {
		setAgent(undefined);
		await expect(
			runRemoteAutoDriveFilterCommand({ action: 'regenerate', sessionId: 'agent-1' })
		).resolves.toMatchObject({ success: false, error: expect.stringContaining('no Auto Drive') });
	});
});
