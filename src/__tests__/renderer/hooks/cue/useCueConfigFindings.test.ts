import { describe, it, expect } from 'vitest';
import { planCueFindingChecks } from '../../../../renderer/hooks/cue/useCueConfigFindings';
import type { CueGraphSession, CueSubscription } from '../../../../shared/cue/contracts';

function sub(name: string, agentId?: string): CueSubscription {
	return { name, event: 'time.heartbeat', enabled: true, prompt: 'go', agent_id: agentId };
}

function graphSession(sessionId: string, subscriptions: CueSubscription[]): CueGraphSession {
	return { sessionId, sessionName: `Agent ${sessionId}`, toolType: 'claude-code', subscriptions };
}

function plan(sessions: CueGraphSession[], roots: Record<string, string | undefined>) {
	return planCueFindingChecks(
		sessions,
		Object.entries(roots).map(([id, projectRoot]) => ({ id, projectRoot }))
	).map((check) => [check.sessionId, check.projectRoot, check.subscriptions.map((s) => s.name)]);
}

describe('planCueFindingChecks', () => {
	it('checks a fan-out once, under its owner and in the owner project', () => {
		const shared = sub('review', 'b');
		expect(
			plan([graphSession('a', [shared]), graphSession('b', [shared])], { a: '/a', b: '/b' })
		).toEqual([['b', '/b', ['review']]]);
	});

	it('keeps a fan-out whose owner the graph does not list', () => {
		expect(plan([graphSession('a', [sub('review', 'gone')])], { a: '/a' })).toEqual([
			['a', '/a', ['review']],
		]);
	});

	it('checks an unowned subscription once per project, and again in another project', () => {
		const unowned = sub('triage');
		expect(
			plan(
				[graphSession('a', [unowned]), graphSession('b', [unowned]), graphSession('c', [unowned])],
				{ a: '/shared', b: '/shared', c: '/other' }
			)
		).toEqual([
			['a', '/shared', ['triage']],
			['c', '/other', ['triage']],
		]);
	});
});
