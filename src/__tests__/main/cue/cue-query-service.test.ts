/**
 * Tests for CueQueryService.
 *
 * Key contract: both getStatus() and getGraphData() must surface dormant
 * sessions (those with a cue config on disk but not yet engine-initialized)
 * regardless of whether the engine is currently enabled. The previous
 * `if (!deps.enabled())` guard meant dormant agents were invisible whenever
 * the engine was running.
 */

import { describe, it, expect, vi } from 'vitest';
import {
	createCueQueryService,
	type CueQueryServiceDeps,
} from '../../../main/cue/cue-query-service';
import {
	DEFAULT_CUE_SETTINGS,
	type CueConfig,
	type CueSettings,
	type CueSubscription,
} from '../../../main/cue/cue-types';
import type { SessionState } from '../../../main/cue/cue-session-state';

// ─── Helpers ─────────────────────────────────────────────────────────────────

function makeConfig(
	subscriptions: CueSubscription[] = [],
	settingsOverrides: Partial<CueSettings> = {}
): CueConfig {
	return {
		subscriptions,
		settings: { ...DEFAULT_CUE_SETTINGS, ...settingsOverrides },
	};
}

function makeState(config?: CueConfig): SessionState {
	return {
		config: config ?? makeConfig(),
		triggerSources: [],
		sleepPrevented: false,
	};
}

function makeSession(id: string, name = `Session-${id}`, projectRoot = `/proj/${id}`) {
	return { id, name, toolType: 'claude-code', projectRoot };
}

function makeDeps(overrides: Partial<CueQueryServiceDeps> = {}): CueQueryServiceDeps {
	return {
		getAllSessions: vi.fn(() => []),
		getSessionStates: vi.fn(() => new Map()),
		getActiveRunCount: vi.fn(() => 0),
		loadConfigForProjectRoot: vi.fn(() => null),
		...overrides,
	};
}

// ─── getStatus ────────────────────────────────────────────────────────────────

describe('getStatus', () => {
	it('returns active session with enabled:true when in registry', () => {
		const session = makeSession('s1');
		const state = makeState(
			makeConfig([
				{ name: 'sub1', event: 'time.heartbeat', enabled: true, prompt: 'p', interval_minutes: 60 },
			])
		);
		const deps = makeDeps({
			getAllSessions: () => [session],
			getSessionStates: () => new Map([['s1', state]]),
			getActiveRunCount: () => 2,
		});
		const svc = createCueQueryService(deps);
		const result = svc.getStatus();

		expect(result).toHaveLength(1);
		expect(result[0].sessionId).toBe('s1');
		expect(result[0].enabled).toBe(true);
		expect(result[0].activeRuns).toBe(2);
		expect(result[0].subscriptionCount).toBe(1);
	});

	it('returns dormant session with enabled:false when engine is running but session not in registry', () => {
		const session = makeSession('s1');
		const config = makeConfig([
			{ name: 'sub1', event: 'time.heartbeat', enabled: true, prompt: 'p', interval_minutes: 30 },
		]);
		const deps = makeDeps({
			getAllSessions: () => [session],
			getSessionStates: () => new Map(), // engine running but s1 not initialized
			loadConfigForProjectRoot: () => config,
		});
		const svc = createCueQueryService(deps);
		const result = svc.getStatus();

		expect(result).toHaveLength(1);
		expect(result[0].sessionId).toBe('s1');
		expect(result[0].enabled).toBe(false);
		expect(result[0].activeRuns).toBe(0);
		expect(result[0].subscriptionCount).toBe(1);
	});

	it('dormant subscriptionCount excludes disabled subscriptions', () => {
		const session = makeSession('s1');
		const config = makeConfig([
			{
				name: 'active-sub',
				event: 'time.heartbeat',
				enabled: true,
				prompt: 'p',
				interval_minutes: 30,
			},
			{
				name: 'disabled-sub',
				event: 'time.heartbeat',
				enabled: false,
				prompt: 'p',
				interval_minutes: 60,
			},
		]);
		const deps = makeDeps({
			getAllSessions: () => [session],
			getSessionStates: () => new Map(),
			loadConfigForProjectRoot: () => config,
		});
		const result = createCueQueryService(deps).getStatus();

		expect(result[0].subscriptionCount).toBe(1);
	});

	it('does not double-report a session that is both in registry and allSessions', () => {
		const session = makeSession('s1');
		const state = makeState();
		const deps = makeDeps({
			getAllSessions: () => [session],
			getSessionStates: () => new Map([['s1', state]]),
			loadConfigForProjectRoot: () => makeConfig(),
		});
		const svc = createCueQueryService(deps);
		const result = svc.getStatus();

		expect(result).toHaveLength(1);
	});

	it('excludes dormant sessions with no cue config', () => {
		const session = makeSession('s1');
		const deps = makeDeps({
			getAllSessions: () => [session],
			getSessionStates: () => new Map(),
			loadConfigForProjectRoot: () => null,
		});
		const svc = createCueQueryService(deps);
		expect(svc.getStatus()).toHaveLength(0);
	});

	it('reports both active and dormant sessions simultaneously', () => {
		const active = makeSession('a1');
		const dormant = makeSession('d1');
		const state = makeState();
		const deps = makeDeps({
			getAllSessions: () => [active, dormant],
			getSessionStates: () => new Map([['a1', state]]),
			loadConfigForProjectRoot: (root) => (root === dormant.projectRoot ? makeConfig() : null),
		});
		const svc = createCueQueryService(deps);
		const result = svc.getStatus();

		expect(result).toHaveLength(2);
		expect(result.find((r) => r.sessionId === 'a1')?.enabled).toBe(true);
		expect(result.find((r) => r.sessionId === 'd1')?.enabled).toBe(false);
	});

	describe('failingSubscriptions', () => {
		const streak = (subscriptionName: string, failing: boolean) => ({
			sessionId: 's1',
			sessionName: 'Session-s1',
			subscriptionName,
			consecutiveFailures: failing ? 5 : 1,
			firstFailedAt: '2026-11-17T03:00:00.000Z',
			lastFailedAt: '2026-11-17T04:00:00.000Z',
			lastStatus: 'failed' as const,
			alertThreshold: 3,
			failing,
		});
		const sub = (name: string, extra: Partial<CueSubscription> = {}): CueSubscription => ({
			name,
			event: 'time.heartbeat',
			enabled: true,
			prompt: 'p',
			interval_minutes: 60,
			...extra,
		});

		it('lists only streaks past the threshold for subscriptions the agent still runs', () => {
			const state = makeState(
				makeConfig([sub('broken'), sub('flaky'), sub('paused', { enabled: false })])
			);
			const svc = createCueQueryService(
				makeDeps({
					getAllSessions: () => [makeSession('s1')],
					getSessionStates: () => new Map([['s1', state]]),
					getFailureStreaks: () => [
						streak('broken', true),
						streak('flaky', false),
						streak('paused', true),
						streak('renamed-away', true),
					],
				})
			);
			const [status] = svc.getStatus();
			expect(status.failingSubscriptions?.map((f) => f.subscriptionName)).toEqual(['broken']);
		});

		it("counts a failing fan-out that another agent's cue.yaml sends to this agent", () => {
			// s2 owns "release" and fans it out to s1 by id; s1's own cue.yaml does
			// not mention it. The dispatcher records the run (and its failure) on s1.
			const release = sub('release', {
				agent_id: 's2',
				fan_out: ['Old Name'],
				fan_out_ids: ['s1'],
			});
			const svc = createCueQueryService(
				makeDeps({
					getAllSessions: () => [makeSession('s1'), makeSession('s2')],
					getSessionStates: () =>
						new Map([
							['s1', makeState(makeConfig([sub('own')]))],
							['s2', makeState(makeConfig([release]))],
						]),
					getFailureStreaks: (sessionId) => (sessionId === 's1' ? [streak('release', true)] : []),
				})
			);
			const s1 = svc.getStatus().find((s) => s.sessionId === 's1')!;
			expect(s1.failingSubscriptions?.map((f) => f.subscriptionName)).toEqual(['release']);
		});

		it('ignores a fan-out from another cue.yaml that does not land on this agent, or is switched off', () => {
			const elsewhere = sub('elsewhere', { agent_id: 's2', fan_out: ['Session-s3'] });
			const off = sub('off', { agent_id: 's2', fan_out: ['Session-s1'], enabled: false });
			const svc = createCueQueryService(
				makeDeps({
					getAllSessions: () => [makeSession('s1'), makeSession('s2'), makeSession('s3')],
					getSessionStates: () =>
						new Map([
							['s1', makeState(makeConfig([sub('own')]))],
							['s2', makeState(makeConfig([elsewhere, off]))],
						]),
					getFailureStreaks: (sessionId) =>
						sessionId === 's1' ? [streak('elsewhere', true), streak('off', true)] : [],
				})
			);
			const s1 = svc.getStatus().find((s) => s.sessionId === 's1')!;
			expect(s1).not.toHaveProperty('failingSubscriptions');
		});

		it('ignores a fan-out another cue.yaml holds but that agent never wires', () => {
			// s2's cue.yaml carries a fan-out owned by another agent, and an
			// unowned one s2 does not run because it is not the config's owner.
			const foreign = sub('foreign', { agent_id: 's9', fan_out: ['Session-s1'] });
			const unowned = sub('unowned', { fan_out: ['Session-s1'] });
			const svc = createCueQueryService(
				makeDeps({
					getAllSessions: () => [makeSession('s1'), makeSession('s2')],
					getSessionStates: () =>
						new Map([
							['s1', makeState(makeConfig([sub('own')]))],
							[
								's2',
								{
									...makeState(makeConfig([foreign, unowned])),
									ownershipWarning: 'another agent owns this cue.yaml',
								},
							],
						]),
					getFailureStreaks: (sessionId) =>
						sessionId === 's1' ? [streak('foreign', true), streak('unowned', true)] : [],
				})
			);
			const s1 = svc.getStatus().find((s) => s.sessionId === 's1')!;
			expect(s1).not.toHaveProperty('failingSubscriptions');
		});

		it('omits the field when nothing is failing', () => {
			const svc = createCueQueryService(
				makeDeps({
					getAllSessions: () => [makeSession('s1')],
					getSessionStates: () => new Map([['s1', makeState(makeConfig([sub('ok')]))]]),
					getFailureStreaks: () => [streak('ok', false)],
				})
			);
			expect(svc.getStatus()[0]).not.toHaveProperty('failingSubscriptions');
		});
	});
});

// ─── getGraphData ─────────────────────────────────────────────────────────────

describe('getGraphData', () => {
	it('never reports a subscription owned by an agent on another install, even one fanning out to a local agent', () => {
		// A repo that is an agent on two machines carries the other machine's
		// subscriptions in its cue.yaml. The pipeline editor builds editable
		// pipelines from this data, so a foreign subscription must not appear
		// here or a save would re-own it to the local agent.
		const session = makeSession('local', 'Substrate');
		const foreignFanOut: CueSubscription = {
			name: 'foreign-fan',
			event: 'time.heartbeat',
			enabled: true,
			prompt: 'p',
			interval_minutes: 60,
			agent_id: 'agent-on-another-mac',
			fan_out: ['Substrate'],
		};
		const ownedHere: CueSubscription = {
			name: 'mine',
			event: 'time.heartbeat',
			enabled: true,
			prompt: 'p',
			interval_minutes: 60,
			agent_id: 'local',
		};
		const config = makeConfig([foreignFanOut, ownedHere]);
		const deps = makeDeps({
			getAllSessions: () => [session],
			getSessionStates: () => new Map([['local', makeState(config)]]),
			loadConfigForProjectRoot: () => config,
		});

		const result = createCueQueryService(deps).getGraphData();

		expect(result[0].subscriptions.map((sub) => sub.name)).toEqual(['mine']);
	});

	it('returns dormant session subscriptions when engine is running but session not initialized', () => {
		const session = makeSession('s1', 'Agent1');
		const sub: CueSubscription = {
			name: 'heartbeat',
			event: 'time.heartbeat',
			enabled: true,
			prompt: 'go',
			interval_minutes: 60,
		};
		const config = makeConfig([sub]);
		const deps = makeDeps({
			getAllSessions: () => [session],
			getSessionStates: () => new Map(),
			loadConfigForProjectRoot: () => config,
		});
		const svc = createCueQueryService(deps);
		const result = svc.getGraphData();

		expect(result).toHaveLength(1);
		expect(result[0].sessionId).toBe('s1');
		expect(result[0].sessionName).toBe('Agent1');
		expect(result[0].subscriptions).toHaveLength(1);
		expect(result[0].subscriptions[0].name).toBe('heartbeat');
	});

	it('does not double-report a session that is both initialized and in allSessions', () => {
		const session = makeSession('s1');
		const sub: CueSubscription = {
			name: 'sub1',
			event: 'time.heartbeat',
			enabled: true,
			prompt: 'p',
			interval_minutes: 60,
		};
		const state = makeState(makeConfig([sub]));
		const deps = makeDeps({
			getAllSessions: () => [session],
			getSessionStates: () => new Map([['s1', state]]),
			loadConfigForProjectRoot: () => makeConfig([sub]),
		});
		const svc = createCueQueryService(deps);
		const result = svc.getGraphData();

		expect(result).toHaveLength(1);
	});

	it('excludes dormant sessions with no cue config', () => {
		const session = makeSession('s1');
		const deps = makeDeps({
			getAllSessions: () => [session],
			getSessionStates: () => new Map(),
			loadConfigForProjectRoot: () => null,
		});
		expect(createCueQueryService(deps).getGraphData()).toHaveLength(0);
	});

	it('filters dormant subscriptions via isSubscriptionParticipant - owned by other agent excluded', () => {
		const session = makeSession('s1', 'A');
		const ownedBySelf: CueSubscription = {
			name: 'mine',
			event: 'time.heartbeat',
			enabled: true,
			prompt: 'p',
			interval_minutes: 30,
			agent_id: 's1',
		};
		const ownedByOther: CueSubscription = {
			name: 'theirs',
			event: 'time.heartbeat',
			enabled: true,
			prompt: 'p',
			interval_minutes: 30,
			agent_id: 'other-session',
		};
		const config = makeConfig([ownedBySelf, ownedByOther]);
		const deps = makeDeps({
			getAllSessions: () => [session],
			getSessionStates: () => new Map(),
			loadConfigForProjectRoot: () => config,
		});
		const result = createCueQueryService(deps).getGraphData();

		expect(result[0].subscriptions).toHaveLength(1);
		expect(result[0].subscriptions[0].name).toBe('mine');
	});

	it('includes fan-out target sessions in dormant graph data', () => {
		const owner = makeSession('owner', 'Owner');
		const target = makeSession('target', 'Target');
		const sub: CueSubscription = {
			name: 'fanout-sub',
			event: 'time.heartbeat',
			enabled: true,
			prompt: 'p',
			interval_minutes: 60,
			agent_id: 'owner',
			fan_out: ['Target'],
		};
		const config = makeConfig([sub]);
		// Neither session is initialized (both dormant)
		const deps = makeDeps({
			getAllSessions: () => [owner, target],
			getSessionStates: () => new Map(),
			loadConfigForProjectRoot: () => config,
		});
		const result = createCueQueryService(deps).getGraphData();

		// Both owner and fan-out target should appear with the sub
		expect(result).toHaveLength(2);
		const targetEntry = result.find((r) => r.sessionId === 'target');
		expect(targetEntry?.subscriptions).toHaveLength(1);
		expect(targetEntry?.subscriptions[0].name).toBe('fanout-sub');
	});
});

// ─── getSettings ─────────────────────────────────────────────────────────────

describe('getSettings', () => {
	it('returns settings from an initialized session', () => {
		const state = makeState(
			makeConfig([], {
				timeout_minutes: 99,
				timeout_on_fail: 'continue',
				max_concurrent: 5,
				queue_size: 20,
			})
		);
		const deps = makeDeps({ getSessionStates: () => new Map([['s1', state]]) });
		const settings = createCueQueryService(deps).getSettings();

		expect(settings.timeout_minutes).toBe(99);
		expect(settings.max_concurrent).toBe(5);
	});

	it('falls back to DEFAULT_CUE_SETTINGS when no sessions are initialized', () => {
		const deps = makeDeps({ getSessionStates: () => new Map() });
		const settings = createCueQueryService(deps).getSettings();

		expect(settings).toEqual(DEFAULT_CUE_SETTINGS);
	});

	it('strips per-root failure_alert_threshold so the Encore panel cannot broadcast it', () => {
		const state = makeState(
			makeConfig([], {
				timeout_minutes: 60,
				timeout_on_fail: 'continue',
				max_concurrent: 1,
				queue_size: 50,
				failure_alert_threshold: 0,
			})
		);
		const deps = makeDeps({ getSessionStates: () => new Map([['s1', state]]) });
		const settings = createCueQueryService(deps).getSettings();

		expect(settings).not.toHaveProperty('failure_alert_threshold');
		expect(settings.timeout_minutes).toBe(60);
	});

	it('strips per-root owner_agent_id so it is never exposed as a global setting', () => {
		// Regression: owner_agent_id is per-root (it names an agent that must live
		// at that cue.yaml's root). When getSettings surfaced the first session's
		// owner_agent_id, the Settings modal read it and saveSettings broadcast it
		// into every cue.yaml - flagging unrelated single-agent projects with a
		// bogus "owner_agent_id does not match any agent" warning.
		const state = makeState(
			makeConfig([], {
				timeout_minutes: 60,
				timeout_on_fail: 'continue',
				max_concurrent: 1,
				queue_size: 50,
				owner_agent_id: 'pedsidian-uuid',
			})
		);
		const deps = makeDeps({ getSessionStates: () => new Map([['s1', state]]) });
		const settings = createCueQueryService(deps).getSettings();

		expect(settings.owner_agent_id).toBeUndefined();
		// Non-ownership global fields still flow through.
		expect(settings.timeout_minutes).toBe(60);
		expect(settings.max_concurrent).toBe(1);
	});
});
