/**
 * `autorun.completed`: one event per finished Auto Run, routed by the
 * completion service to the subscriptions that name the agent that ran it.
 */

import { describe, it, expect, vi } from 'vitest';

import {
	createCueCompletionService,
	matchesAutoRunSource,
	type CueCompletionServiceDeps,
	type CueCompletionSessionView,
} from '../../../main/cue/cue-completion-service';
import type { CueFanInTracker } from '../../../main/cue/cue-fan-in-tracker';
import type { CueConfig, CueSubscription } from '../../../main/cue/cue-types';
import {
	parseCueAutoRunCompletion,
	type CueAutoRunCompletion,
} from '../../../shared/cue/contracts';

const WORKER = { id: 'worker-id', name: 'Worker' };
const REVIEWER = { id: 'reviewer-id', name: 'Reviewer' };

function sub(overrides: Partial<CueSubscription> = {}): CueSubscription {
	return {
		name: 'review-after-run',
		event: 'autorun.completed',
		enabled: true,
		prompt: 'Review it',
		source_session: 'Worker',
		...overrides,
	};
}

function completion(overrides: Partial<CueAutoRunCompletion> = {}): CueAutoRunCompletion {
	return {
		sessionId: WORKER.id,
		documents: ['phase-1', 'phase-2'],
		completedTasks: 7,
		totalTasks: 9,
		status: 'completed',
		elapsedTimeMs: 61_000,
		...overrides,
	};
}

function setup(
	views: Record<
		string,
		{ subs: CueSubscription[]; ownershipWarning?: string; maxChainDepth?: number }
	>,
	enabled = true
) {
	const configs = new Map<string, CueCompletionSessionView>();
	for (const [ownerId, view] of Object.entries(views)) {
		configs.set(ownerId, {
			config: {
				subscriptions: view.subs,
				settings: view.maxChainDepth ? { max_chain_depth: view.maxChainDepth } : {},
			} as unknown as CueConfig,
			ownershipWarning: view.ownershipWarning,
		});
	}
	// One accepted run per dispatch, as the dispatch service answers for a live target.
	const onDispatch = vi.fn<CueCompletionServiceDeps['onDispatch']>(() => 1);
	const handleCompletion = vi.fn();
	const onLog = vi.fn();
	const service = createCueCompletionService({
		enabled: () => enabled,
		getSessions: () => [WORKER, REVIEWER],
		getSessionConfigs: () => configs,
		fanInTracker: { handleCompletion } as unknown as CueFanInTracker,
		onDispatch,
		onLog,
		maxChainDepth: 10,
	});
	return { service, onDispatch, handleCompletion, onLog };
}

describe('autorun.completed routing', () => {
	it('fires the subscription that names the agent, with the run in the payload', () => {
		const { service, onDispatch } = setup({ [REVIEWER.id]: { subs: [sub()] } });

		expect(service.notifyAutoRunCompleted(completion())).toBe(1);

		expect(onDispatch).toHaveBeenCalledOnce();
		const [ownerId, firedSub, event, sourceName, ...lineage] = onDispatch.mock.calls[0];
		expect(ownerId).toBe(REVIEWER.id);
		expect(firedSub.name).toBe('review-after-run');
		expect(sourceName).toBe('Worker');
		// A run the user started is a new chain root: depth 0, no root or parent.
		expect(lineage).toEqual([0, undefined, undefined]);
		expect(event.type).toBe('autorun.completed');
		expect(event.payload).toEqual({
			sourceSession: 'Worker',
			sourceSessionId: WORKER.id,
			sourceAgentId: WORKER.id,
			status: 'completed',
			durationMs: 61_000,
			documents: ['phase-1', 'phase-2'],
			completedTasks: 7,
			totalTasks: 9,
		});
	});

	it.each(['stopped', 'failed'] as const)('fires on a %s run and reports the status', (status) => {
		const { service, onDispatch } = setup({ [REVIEWER.id]: { subs: [sub()] } });

		expect(service.notifyAutoRunCompleted(completion({ status }))).toBe(1);
		expect(onDispatch.mock.calls[0][2].payload.status).toBe(status);
	});

	it('does not fire for another agent, a disabled subscription, or a stopped engine', () => {
		const other = setup({ [REVIEWER.id]: { subs: [sub({ source_session: 'Someone Else' })] } });
		expect(other.service.notifyAutoRunCompleted(completion())).toBe(0);

		const disabled = setup({ [REVIEWER.id]: { subs: [sub({ enabled: false })] } });
		expect(disabled.service.notifyAutoRunCompleted(completion())).toBe(0);

		const off = setup({ [REVIEWER.id]: { subs: [sub()] } }, false);
		expect(off.service.notifyAutoRunCompleted(completion())).toBe(0);
		expect(off.onDispatch).not.toHaveBeenCalled();
	});

	it('matches by stable id when the name in source_session is stale', () => {
		const renamed = sub({ source_session: 'Old Name', source_session_ids: [WORKER.id] });
		const { service } = setup({ [REVIEWER.id]: { subs: [renamed] } });

		expect(service.notifyAutoRunCompleted(completion())).toBe(1);
	});

	it('fires on any one of several sources, without a fan-in wait', () => {
		const either = sub({ source_session: ['Worker', 'Someone Else'] });
		const { service, onDispatch, handleCompletion } = setup({ [REVIEWER.id]: { subs: [either] } });

		expect(service.notifyAutoRunCompleted(completion())).toBe(1);
		expect(onDispatch).toHaveBeenCalledOnce();
		expect(handleCompletion).not.toHaveBeenCalled();
	});

	it('honors filter, agent_id and the ownership gate', () => {
		const onlyFailed = setup({
			[REVIEWER.id]: { subs: [sub({ filter: { status: 'failed' } })] },
		});
		expect(onlyFailed.service.notifyAutoRunCompleted(completion())).toBe(0);
		expect(onlyFailed.service.notifyAutoRunCompleted(completion({ status: 'failed' }))).toBe(1);

		const boundElsewhere = setup({ [REVIEWER.id]: { subs: [sub({ agent_id: 'another-agent' })] } });
		expect(boundElsewhere.service.notifyAutoRunCompleted(completion())).toBe(0);

		const nonOwner = setup({
			[REVIEWER.id]: { subs: [sub()], ownershipWarning: 'not the owner' },
		});
		expect(nonOwner.service.notifyAutoRunCompleted(completion())).toBe(0);
	});

	it('leaves agent.completed subscriptions alone, and agent completions leave it alone', () => {
		const chain = sub({ name: 'chain', event: 'agent.completed' });
		const { service, onDispatch } = setup({ [REVIEWER.id]: { subs: [chain, sub()] } });

		service.notifyAutoRunCompleted(completion());
		expect(onDispatch.mock.calls.map((call) => call[1].name)).toEqual(['review-after-run']);

		onDispatch.mockClear();
		service.notifyAgentCompleted(WORKER.id, { status: 'completed' });
		expect(onDispatch.mock.calls.map((call) => call[1].name)).toEqual(['chain']);
	});
});

describe('autorun.completed dispatch count', () => {
	it('counts a subscription only when a run was accepted', () => {
		const { service, onDispatch } = setup({
			[REVIEWER.id]: { subs: [sub(), sub({ name: 'second' })] },
		});
		// The first subscription's targets are all gone: the dispatcher takes no run.
		onDispatch.mockReturnValueOnce(0);

		expect(service.notifyAutoRunCompleted(completion())).toBe(1);
		expect(onDispatch).toHaveBeenCalledTimes(2);
	});

	it('counts a fan-out subscription once, however many runs it accepted', () => {
		const { service, onDispatch } = setup({ [REVIEWER.id]: { subs: [sub()] } });
		onDispatch.mockReturnValueOnce(3);

		expect(service.notifyAutoRunCompleted(completion())).toBe(1);
	});
});

describe('autorun.completed chain lineage', () => {
	it('continues the chain of the Cue run that started the Auto Run, once', () => {
		const { service, onDispatch } = setup({ [REVIEWER.id]: { subs: [sub()] } });
		service.noteAutoRunLaunched(WORKER.id, {
			runId: 'run-2',
			chainDepth: 2,
			chainRootId: 'run-0',
		});

		service.notifyAutoRunCompleted(completion());
		// One hop past the run that started it, under the same root, with that run as parent.
		expect(onDispatch.mock.calls[0].slice(4)).toEqual([3, 'run-0', 'run-2']);

		// The record is spent: the agent's next run is the user's own, a new root.
		service.notifyAutoRunCompleted(completion());
		expect(onDispatch.mock.calls[1].slice(4)).toEqual([0, undefined, undefined]);
	});

	it('roots the chain at the launching run when that run was itself a root', () => {
		const { service, onDispatch } = setup({ [REVIEWER.id]: { subs: [sub()] } });
		service.noteAutoRunLaunched(WORKER.id, { runId: 'run-0', chainDepth: 0 });

		service.notifyAutoRunCompleted(completion());
		expect(onDispatch.mock.calls[0].slice(4)).toEqual([1, 'run-0', 'run-0']);
	});

	it('stops at the chain depth limit, so a trigger that starts the next run cannot loop', () => {
		const { service, onDispatch, onLog } = setup({ [REVIEWER.id]: { subs: [sub()] } });
		service.noteAutoRunLaunched(WORKER.id, { runId: 'run-9', chainDepth: 9, chainRootId: 'r' });

		expect(service.notifyAutoRunCompleted(completion())).toBe(0);
		expect(onDispatch).not.toHaveBeenCalled();
		expect(onLog).toHaveBeenCalledWith('error', expect.stringContaining('Max chain depth (10)'));
	});

	it("honors the owner's own max_chain_depth", () => {
		const { service, onDispatch } = setup({
			[REVIEWER.id]: { subs: [sub()], maxChainDepth: 2 },
		});
		service.noteAutoRunLaunched(WORKER.id, { runId: 'run-1', chainDepth: 1 });

		expect(service.notifyAutoRunCompleted(completion())).toBe(0);
		expect(onDispatch).not.toHaveBeenCalled();
	});

	it('spends the record even while Cue is off', () => {
		let enabled = false;
		const configs = new Map<string, CueCompletionSessionView>([
			[REVIEWER.id, { config: { subscriptions: [sub()], settings: {} } as unknown as CueConfig }],
		]);
		const onDispatch = vi.fn<CueCompletionServiceDeps['onDispatch']>(() => 1);
		const service = createCueCompletionService({
			enabled: () => enabled,
			getSessions: () => [WORKER, REVIEWER],
			getSessionConfigs: () => configs,
			fanInTracker: { handleCompletion: vi.fn() } as unknown as CueFanInTracker,
			onDispatch,
			onLog: vi.fn(),
			maxChainDepth: 10,
		});
		service.noteAutoRunLaunched(WORKER.id, { runId: 'run-4', chainDepth: 4 });

		expect(service.notifyAutoRunCompleted(completion())).toBe(0);
		enabled = true;
		service.notifyAutoRunCompleted(completion());
		expect(onDispatch.mock.calls[0].slice(4)).toEqual([0, undefined, undefined]);
	});
});

describe('matchesAutoRunSource', () => {
	it('takes a name or an id in source_session, and an id in source_session_ids', () => {
		expect(matchesAutoRunSource(sub({ source_session: 'Worker' }), 'worker-id', 'Worker')).toBe(
			true
		);
		expect(matchesAutoRunSource(sub({ source_session: 'worker-id' }), 'worker-id', 'Worker')).toBe(
			true
		);
		expect(
			matchesAutoRunSource(
				sub({ source_session: undefined, source_session_ids: 'worker-id' }),
				'worker-id',
				'Worker'
			)
		).toBe(true);
		// A name is never read out of source_session_ids.
		expect(
			matchesAutoRunSource(
				sub({ source_session: undefined, source_session_ids: ['Worker'] }),
				'worker-id',
				'Worker'
			)
		).toBe(false);
	});
});

describe('parseCueAutoRunCompletion', () => {
	it('accepts a well-formed report', () => {
		expect(parseCueAutoRunCompletion(completion())).toEqual(completion());
	});

	it('refuses a report with no agent or an unknown status', () => {
		expect(parseCueAutoRunCompletion(null)).toBeNull();
		expect(parseCueAutoRunCompletion({ ...completion(), sessionId: '' })).toBeNull();
		expect(parseCueAutoRunCompletion({ ...completion(), status: 'timeout' })).toBeNull();
	});

	it('normalizes counts and drops document entries that are not names', () => {
		expect(
			parseCueAutoRunCompletion({
				sessionId: 'a',
				status: 'stopped',
				documents: ['one', 7, '', null, 'two'],
				completedTasks: -3,
				totalTasks: '9',
				elapsedTimeMs: 12.9,
			})
		).toEqual({
			sessionId: 'a',
			status: 'stopped',
			documents: ['one', 'two'],
			completedTasks: 0,
			totalTasks: 0,
			elapsedTimeMs: 12,
		});
	});
});
