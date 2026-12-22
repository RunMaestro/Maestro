/**
 * @file hosted-autorun-feed.test.ts
 * @description `maestro-cli auto-run-status` reads the web server's run record. A local or SSH run
 * reaches it from the renderer that runs it; a hosted agent's run is its host's, and reaches it
 * from the peer mirror under the agent's id here. Before this feed the CLI answered "No Auto Run is
 * active" while the host ran the agent's run (2026-12-21).
 */

import { describe, expect, it, vi } from 'vitest';

import { feedHostedAutoRunToLiveState } from '../../../main/federation/hosted-autorun-feed';
import type { AutoRunBroadcastState } from '../../../shared/autoRunBroadcast';
import type { MirrorPush } from '../../../shared/maestro-lib/client/peer-mirror';

const agents = [
	{ id: 'row-local' },
	{ id: 'row-hosted', liftedTo: { peer: 'pedtome', agentId: 'host-agent', at: 1 } },
];
const frame: AutoRunBroadcastState = {
	isRunning: true,
	totalTasks: 3,
	completedTasks: 1,
	currentTaskIndex: 1,
};
const autorun = (agentId: string, state: AutoRunBroadcastState | null): MirrorPush => ({
	peerId: 'pedtome',
	event: { type: 'agent.autorun', agentId, state },
});

describe('feedHostedAutoRunToLiveState', () => {
	it("records the host's run under the hosted agent's id here, and its end", () => {
		const sink = vi.fn();
		feedHostedAutoRunToLiveState(autorun('host-agent', frame), () => agents, sink);
		feedHostedAutoRunToLiveState(autorun('host-agent', null), () => agents, sink);
		expect(sink.mock.calls).toEqual([
			['row-hosted', frame],
			['row-hosted', null],
		]);
	});

	it('ignores a run of a host agent no record here points at, and every other push', () => {
		const sink = vi.fn();
		feedHostedAutoRunToLiveState(autorun('someone-else', frame), () => agents, sink);
		feedHostedAutoRunToLiveState(
			{ peerId: 'pedtome', event: { type: 'agent.removed', agentId: 'host-agent' } } as MirrorPush,
			() => agents,
			sink
		);
		expect(sink).not.toHaveBeenCalled();
	});

	it('does nothing without a web server', () => {
		const readAgents = vi.fn(() => agents);
		feedHostedAutoRunToLiveState(autorun('host-agent', frame), readAgents, null);
		expect(readAgents).not.toHaveBeenCalled();
	});
});
