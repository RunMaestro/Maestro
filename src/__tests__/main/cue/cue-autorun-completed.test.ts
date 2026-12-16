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
	views: Record<string, { subs: CueSubscription[]; ownershipWarning?: string }>,
	enabled = true
) {
	const configs = new Map<string, CueCompletionSessionView>();
	for (const [ownerId, view] of Object.entries(views)) {
		configs.set(ownerId, {
			config: { subscriptions: view.subs, settings: {} } as unknown as CueConfig,
			ownershipWarning: view.ownershipWarning,
		});
	}
	const onDispatch = vi.fn<CueCompletionServiceDeps['onDispatch']>();
	const handleCompletion = vi.fn();
	const service = createCueCompletionService({
		enabled: () => enabled,
		getSessions: () => [WORKER, REVIEWER],
		getSessionConfigs: () => configs,
		fanInTracker: { handleCompletion } as unknown as CueFanInTracker,
		onDispatch,
		onLog: vi.fn(),
		maxChainDepth: 10,
	});
	return { service, onDispatch, handleCompletion };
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
		// A new chain root: no depth, root or parent carried over.
		expect(lineage).toEqual([]);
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
