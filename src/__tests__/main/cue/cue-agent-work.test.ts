import { describe, it, expect, beforeEach, vi } from 'vitest';

const mockIsSessionBusyWithCli = vi.fn<(sessionId: string) => boolean>();
vi.mock('../../../shared/cli-activity', () => ({
	isSessionBusyWithCli: (sessionId: string) => mockIsSessionBusyWithCli(sessionId),
}));

import { collectAgentWork, type AgentWorkSources } from '../../../main/cue/cue-agent-work';

const NOTHING: AgentWorkSources = {
	processes: [],
	queuedMessages: [],
	isAutoRunning: false,
	cueWork: [],
};

describe('collectAgentWork', () => {
	beforeEach(() => {
		mockIsSessionBusyWithCli.mockReset();
		mockIsSessionBusyWithCli.mockReturnValue(false);
	});

	it('is empty for an agent with nothing to do', () => {
		expect(collectAgentWork('a', NOTHING)).toEqual([]);
	});

	it('lists every source of work', () => {
		mockIsSessionBusyWithCli.mockReturnValue(true);
		const work = collectAgentWork('a', {
			processes: [{ sessionId: 'a-ai-tab1', startTime: 5 }],
			queuedMessages: [{ id: 'm1' }],
			isAutoRunning: true,
			cueWork: [{ key: 'cue-run:r1', fromIdleTrigger: true }],
		});
		expect(work).toEqual([
			{ key: 'turn:a-ai-tab1:5' },
			{ key: 'queued:m1' },
			{ key: 'autorun' },
			{ key: 'cli-playbook' },
			{ key: 'cue-run:r1', fromIdleTrigger: true },
		]);
	});

	it('counts forced-parallel turns and leaves out other agents and terminals', () => {
		const work = collectAgentWork('a', {
			...NOTHING,
			processes: [
				{ sessionId: 'a-ai-tab1-fp-99', startTime: 1 },
				{ sessionId: 'a-terminal-t1', startTime: 1 },
				{ sessionId: 'b-ai-tab1', startTime: 1 },
			],
		});
		expect(work.map((w) => w.key)).toEqual(['turn:a-ai-tab1-fp-99:1']);
	});
});
