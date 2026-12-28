import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

import { captureMessage } from '../../../main/utils/sentry';
import {
	checkHostedAgentLaunch,
	hostedTurnRunner,
	installHostedLaunchGuard,
} from '../../../main/utils/hosted-launch-guard';
import {
	HOSTED_SSH_RUNS,
	HOSTED_STATELESS_HELPERS,
	cueAssistProcessId,
	statelessHelperOfProcess,
	type HostedLaunchFeature,
} from '../../../shared/maestro-lib/agents/hosted-launch';
import { AGENT_MODES, agentModeFields } from '../../helpers/mockSession';

/** Launches no list allows: turns that belong on the host, and an unnamed one-shot. */
const UNLISTED: HostedLaunchFeature[] = [
	'consult',
	'groom-context',
	'cue-run',
	'group-chat-participant',
];
const runTurn = vi.fn();

describe('checkHostedAgentLaunch', () => {
	let hostedEnabled = true;

	const install = (mode: (typeof AGENT_MODES)[number]) =>
		installHostedLaunchGuard({
			sessions: () => [{ id: 'agent-1', name: 'Docs', ...agentModeFields(mode) }],
			hostedEnabled: () => hostedEnabled,
			runTurn,
		});

	beforeEach(() => {
		hostedEnabled = true;
		vi.mocked(captureMessage).mockClear();
	});
	afterEach(() => installHostedLaunchGuard(null));

	it.each(AGENT_MODES)('lets every stateless helper of a %s agent through unreported', (mode) => {
		install(mode);
		for (const helper of Object.keys(HOSTED_STATELESS_HELPERS) as HostedLaunchFeature[]) {
			expect(checkHostedAgentLaunch('agent-1', helper)).toBe(
				mode === 'hosted' ? 'allowed' : 'not-hosted'
			);
		}
		expect(captureMessage).not.toHaveBeenCalled();
	});

	it.each(AGENT_MODES)(
		'lets a managed consult of a %s agent through unreported: it runs over SSH by decision',
		(mode) => {
			install(mode);
			for (const run of Object.keys(HOSTED_SSH_RUNS) as HostedLaunchFeature[]) {
				expect(checkHostedAgentLaunch('agent-1', run)).toBe(
					mode === 'hosted' ? 'allowed' : 'not-hosted'
				);
			}
			expect(captureMessage).not.toHaveBeenCalled();
		}
	);

	it('lists the managed consult as an SSH run with its reason (G3)', () => {
		expect(HOSTED_SSH_RUNS['managed-consult']).toContain('admission stays here');
	});

	it.each(AGENT_MODES)(
		'refuses and reports an unlisted launch of a %s agent only when it is hosted, by feature name',
		(mode) => {
			install(mode);
			for (const feature of UNLISTED) {
				if (mode === 'hosted') {
					expect(() => checkHostedAgentLaunch('agent-1', feature)).toThrow('Docs');
				} else {
					expect(checkHostedAgentLaunch('agent-1', feature)).toBe('not-hosted');
				}
			}
			if (mode === 'hosted') {
				expect(captureMessage).toHaveBeenCalledTimes(UNLISTED.length);
				expect(captureMessage).toHaveBeenCalledWith(
					'Hosted agent launch on this machine: consult',
					'warning',
					{ feature: 'consult', agentId: 'agent-1' }
				);
			} else {
				expect(captureMessage).not.toHaveBeenCalled();
			}
		}
	);

	it('reads a lifted record as its SSH agent while hosted agents are off', () => {
		install('hosted');
		hostedEnabled = false;
		expect(checkHostedAgentLaunch('agent-1', 'cue-run')).toBe('not-hosted');
		expect(captureMessage).not.toHaveBeenCalled();
	});

	it.each([true, false])(
		'blocks the auxiliary provider launch for a station row with hosting=%s',
		(enabled) => {
			installHostedLaunchGuard({
				sessions: () => [
					{
						id: 'agent-1',
						liftedTo: { peer: 'box', agentId: 'host-1', at: 1, stationRemoteId: 'r1' },
					},
				],
				hostedEnabled: () => enabled,
				runTurn,
			});
			expect(() => checkHostedAgentLaunch('agent-1', 'managed-consult')).toThrow(
				'linked Federation station'
			);
		}
	);

	it('lets a launch through, unreported, when the store cannot be read', () => {
		installHostedLaunchGuard({
			sessions: () => {
				throw new Error('store is locked');
			},
			hostedEnabled: () => true,
			runTurn,
		});
		expect(checkHostedAgentLaunch('agent-1', 'consult')).toBe('not-hosted');
		// The features that route to the host fail instead: they must not take the agent for local.
		expect(() => hostedTurnRunner('agent-1')).toThrow('store is locked');
		expect(captureMessage).not.toHaveBeenCalled();
	});

	it('checks nothing for a launch with no agent, an unknown agent, or no installed stores', () => {
		install('hosted');
		expect(checkHostedAgentLaunch(undefined, 'consult')).toBe('not-hosted');
		expect(checkHostedAgentLaunch('someone-else', 'consult')).toBe('not-hosted');
		installHostedLaunchGuard(null);
		expect(checkHostedAgentLaunch('agent-1', 'consult')).toBe('not-hosted');
		expect(captureMessage).not.toHaveBeenCalled();
	});
});

describe('hostedTurnRunner', () => {
	afterEach(() => installHostedLaunchGuard(null));

	it.each(AGENT_MODES)(
		'runs a turn of a %s agent on its host only when it is hosted',
		async (mode) => {
			let hostedEnabled = true;
			installHostedLaunchGuard({
				sessions: () => [{ id: 'agent-1', ...agentModeFields(mode) }],
				hostedEnabled: () => hostedEnabled,
				runTurn,
			});
			runTurn.mockReset().mockResolvedValue({ status: 'completed', answer: 'done' });
			const run = hostedTurnRunner('agent-1');
			if (mode !== 'hosted') {
				expect(run).toBeUndefined();
				return;
			}
			await run?.({ prompt: 'go', permissionMode: 'full', timeoutMs: 1 });
			expect(runTurn).toHaveBeenCalledWith({
				prompt: 'go',
				permissionMode: 'full',
				timeoutMs: 1,
				agentId: 'agent-1',
				pointer: expect.objectContaining({ peer: 'box', agentId: 'h1' }),
			});
			hostedEnabled = false;
			expect(hostedTurnRunner('agent-1')).toBeUndefined();
		}
	);

	it('knows no hosted agent where no stores are installed (the headless Cue engine)', () => {
		expect(hostedTurnRunner('agent-1')).toBeUndefined();
	});
});

describe('statelessHelperOfProcess', () => {
	it('names the Cue AI chat helper by its id, and no real turn', () => {
		expect(statelessHelperOfProcess(cueAssistProcessId('agent-1', 5), 'agent-1')).toBe(
			'cue-assist'
		);
		for (const turn of ['agent-1-ai-tab', 'agent-1-batch-1', 'agent-1-synopsis-1', 'agent-1']) {
			expect(statelessHelperOfProcess(turn, 'agent-1')).toBeUndefined();
		}
		// Another agent's helper is not this agent's.
		expect(statelessHelperOfProcess(cueAssistProcessId('agent-2', 5), 'agent-1')).toBeUndefined();
	});
});
