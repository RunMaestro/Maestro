/**
 * Tests for authOutageStore - one prompt per provider, and the resume that puts
 * every blocked agent back to work.
 *
 * Both behaviors here come from the same field report: an expired token took a
 * whole board down, and the recovery was (a) a wall of identical dialogs and
 * (b) hunting through agents for the messages that had to be re-sent.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import {
	noteBlockedTabDispatched,
	releaseSwitchedAgent,
	reportAuthFailure,
	resolveAuthOutage,
	providerKeyForSession,
	selectAuthOutage,
	startManualReauth,
	startAccountReauth,
	useAuthOutageStore,
} from '../../../renderer/stores/authOutageStore';
import { useSessionStore } from '../../../renderer/stores/sessionStore';
import { createMockSession, pairedStationFields } from '../../helpers/mockSession';
import { createMockAITab } from '../../helpers/mockTab';
import type { Session } from '../../../renderer/types';

const clearAgentError = vi.fn();
const replayAfterAuth = vi.fn();
const retryStartupOutagesNow = vi.fn();

vi.mock('../../../renderer/stores/agentStore', () => ({
	useAgentStore: {
		getState: () => ({ clearAgentError }),
	},
}));

vi.mock('../../../renderer/stores/retryStore', () => ({
	replayAfterAuth: (...args: unknown[]) => replayAfterAuth(...args),
	retryStartupOutagesNow: (...args: unknown[]) => retryStartupOutagesNow(...args),
}));

function seed(sessions: Session[]): void {
	useSessionStore.setState({ sessions } as never);
}

function agent(overrides: Partial<Session>): Session {
	return createMockSession({ toolType: 'claude-code', ...overrides });
}

beforeEach(() => {
	vi.clearAllMocks();
	vi.useFakeTimers();
	useAuthOutageStore.setState({ outages: {} });
	seed([]);
});

describe('providerKeyForSession', () => {
	it('groups local agents of the same type together', () => {
		expect(providerKeyForSession(agent({ id: 'a' }))).toBe(
			providerKeyForSession(agent({ id: 'b' }))
		);
	});

	it('separates agents of different types', () => {
		expect(providerKeyForSession(agent({ id: 'a', toolType: 'codex' }))).not.toBe(
			providerKeyForSession(agent({ id: 'b' }))
		);
	});

	// An SSH remote has its own credential store: logging in locally does
	// nothing for it, so it must never share a prompt with the local install.
	it('separates the same agent on an SSH remote from the local one', () => {
		const remote = agent({
			id: 'r',
			sessionSshRemoteConfig: { enabled: true, remoteId: 'remote-1' },
		});
		expect(providerKeyForSession(remote)).not.toBe(providerKeyForSession(agent({ id: 'l' })));
	});

	// A paired station has no SSH config, and its accounts are its own.
	it('keys an agent on a paired station by that station, not by the local install', () => {
		const onStation = (id: string, remoteId: string) =>
			agent({ id, toolType: 'codex', ...pairedStationFields(remoteId) });
		const key = providerKeyForSession(onStation('p', 'paired:st1'));
		expect(key).not.toBe(providerKeyForSession(agent({ id: 'l', toolType: 'codex' })));
		expect(key).not.toBe(providerKeyForSession(onStation('q', 'paired:st2')));
		expect(key).toBe(providerKeyForSession(onStation('r', 'paired:st1')));
	});

	it('ignores a disabled SSH config', () => {
		const disabled = agent({
			id: 'd',
			sessionSshRemoteConfig: { enabled: false, remoteId: 'remote-1' },
		});
		expect(providerKeyForSession(disabled)).toBe(providerKeyForSession(agent({ id: 'l' })));
	});
});

describe('an agent only a Federation host knows', () => {
	it('is on the roster, but resume replays nothing for it here', () => {
		seed([
			agent({ id: 'row', sessionSshRemoteConfig: { enabled: true, remoteId: 'r1' } as never }),
		]);
		const hostAgent = {
			...agent({ id: 'h1', sessionSshRemoteConfig: { enabled: true, remoteId: 'r1' } as never }),
			onHost: 'Box',
		};
		const { opened, providerKey } = reportAuthFailure({
			sessionId: 'h1',
			message: 'expired',
			tabId: 't1',
			hostAgent,
		});
		expect(opened).toBe(true);
		expect(reportAuthFailure({ sessionId: 'row', message: 'expired', tabId: 't2' }).opened).toBe(
			false
		);

		resolveAuthOutage(providerKey!, true);
		vi.runAllTimers();
		expect(replayAfterAuth.mock.calls).toEqual([['row', ['t2']]]);
	});

	it('keeps its host record and the time of its latest rejection', () => {
		const hostAgent = { ...agent({ id: 'h1' }), onHost: 'Box' };
		const fail = () =>
			reportAuthFailure({ sessionId: 'h1', message: 'expired', tabId: 't1', hostAgent });
		const { providerKey } = fail();
		vi.advanceTimersByTime(5000);
		fail();

		const outage = selectAuthOutage(providerKey)(useAuthOutageStore.getState())!;
		expect(outage.blocked).toEqual([
			{ sessionId: 'h1', tabIds: ['t1'], hostAgent, lastFailureAt: outage.startedAt + 5000 },
		]);
	});
});

describe('reportAuthFailure', () => {
	it('captures the failed turn provider and account after the selection changes', () => {
		const tab = createMockAITab({
			id: 'failed',
			tabProvider: 'claude-code',
			turnProvider: 'codex',
		});
		const session = agent({
			id: 'a',
			aiTabs: [tab],
			customPath: '/claude',
			customEnvVars: { CLAUDE_CONFIG_DIR: '/claude' },
			providerOverrides: {
				codex: { customPath: '/codex', customEnvVars: { CODEX_HOME: '/codex-failed' } },
			},
		});
		seed([session]);
		const { providerKey } = reportAuthFailure({
			sessionId: 'a',
			tabId: tab.id,
			message: 'expired',
		});
		const outage = useAuthOutageStore.getState().outages[providerKey!];
		expect(outage.toolType).toBe('codex');
		expect(outage.host).toMatchObject({
			toolType: 'codex',
			customPath: '/codex',
			customEnvVars: { CODEX_HOME: '/codex-failed' },
		});
		seed([{ ...session, toolType: 'opencode' }]);
		expect(outage.host?.toolType).toBe('codex');
		expect(startAccountReauth('codex', outage.host).providerKey).toBe(providerKey);
	});

	it('separates simultaneous failures of the same provider on different accounts', () => {
		seed([
			agent({ id: 'a', customEnvVars: { CLAUDE_CONFIG_DIR: '/accounts/a' } }),
			agent({ id: 'b', customEnvVars: { CLAUDE_CONFIG_DIR: '/accounts/b' } }),
		]);
		const first = reportAuthFailure({ sessionId: 'a', message: 'expired' });
		const second = reportAuthFailure({ sessionId: 'b', message: 'expired' });
		expect(first.providerKey).not.toBe(second.providerKey);
		expect(Object.keys(useAuthOutageStore.getState().outages)).toHaveLength(2);
	});

	it('retains an explicitly captured launch owner when its tab has closed', () => {
		seed([agent({ id: 'a', aiTabs: [] })]);
		const { providerKey } = reportAuthFailure({
			sessionId: 'a',
			tabId: 'closed',
			provider: 'codex',
			message: 'expired',
		});
		expect(useAuthOutageStore.getState().outages[providerKey!].host?.toolType).toBe('codex');
	});

	it('opens an outage for the first blocked agent', () => {
		seed([agent({ id: 'a' })]);

		const result = reportAuthFailure({ sessionId: 'a', message: 'expired', tabId: 't1' });

		expect(result.opened).toBe(true);
		expect(result.providerKey).toBe('claude-code');
	});

	// The behavior the user asked for: 30 agents, one provider, one notice.
	it('reports once for 30 agents sharing one provider, but rosters all 30', () => {
		const agents = Array.from({ length: 30 }, (_, i) => agent({ id: `a${i}` }));
		seed(agents);

		const opened = agents.filter(
			(a, i) => reportAuthFailure({ sessionId: a.id, message: 'expired', tabId: `t${i}` }).opened
		);

		expect(opened).toHaveLength(1);
		expect(useAuthOutageStore.getState().outages['claude-code'].blocked).toHaveLength(30);
	});

	it('opens a separate outage per provider', () => {
		seed([agent({ id: 'a' }), agent({ id: 'b', toolType: 'codex' })]);

		expect(reportAuthFailure({ sessionId: 'a', message: 'x' }).opened).toBe(true);
		expect(reportAuthFailure({ sessionId: 'b', message: 'x' }).opened).toBe(true);
	});

	it('never joins a paired station failure to the outage of the local install', () => {
		seed([
			agent({ id: 'local', toolType: 'codex' }),
			agent({ id: 'hosted', toolType: 'codex', ...pairedStationFields('paired:st1') }),
		]);
		reportAuthFailure({ sessionId: 'local', message: 'x' });
		const { opened, providerKey } = reportAuthFailure({ sessionId: 'hosted', message: 'x' });

		expect(opened).toBe(true);
		const { outages } = useAuthOutageStore.getState();
		expect(outages[providerKey!].sshRemoteId).toBe('paired:st1');
		expect(outages['codex'].blocked.map((b) => b.sessionId)).toEqual(['local']);
	});

	it('records each failing tab of the same agent', () => {
		seed([agent({ id: 'a' })]);

		reportAuthFailure({ sessionId: 'a', message: 'x', tabId: 't1' });
		reportAuthFailure({ sessionId: 'a', message: 'x', tabId: 't2' });
		// A repeat of a tab already recorded must not duplicate it.
		reportAuthFailure({ sessionId: 'a', message: 'x', tabId: 't1' });

		expect(useAuthOutageStore.getState().outages['claude-code'].blocked).toEqual([
			{ sessionId: 'a', tabIds: ['t1', 't2'], lastFailureAt: expect.any(Number) },
		]);
	});

	it('keeps the first failure message rather than the latest', () => {
		seed([agent({ id: 'a' }), agent({ id: 'b' })]);

		reportAuthFailure({ sessionId: 'a', message: 'first' });
		reportAuthFailure({ sessionId: 'b', message: 'second' });

		expect(useAuthOutageStore.getState().outages['claude-code'].message).toBe('first');
	});

	it('marks the outage as pipeline-driven when any blocked agent was one', () => {
		seed([agent({ id: 'a' }), agent({ id: 'b' })]);

		reportAuthFailure({ sessionId: 'a', message: 'x' });
		reportAuthFailure({ sessionId: 'b', message: 'x', fromPipeline: true });

		expect(useAuthOutageStore.getState().outages['claude-code'].fromPipeline).toBe(true);
	});

	it('ignores an unknown agent', () => {
		expect(reportAuthFailure({ sessionId: 'gone', message: 'x' })).toEqual({
			opened: false,
			providerKey: null,
		});
		expect(useAuthOutageStore.getState().outages).toEqual({});
	});
});

describe('resolveAuthOutage', () => {
	it('clears the error and replays the failed turn for every blocked agent', () => {
		seed([agent({ id: 'a' }), agent({ id: 'b' })]);
		reportAuthFailure({ sessionId: 'a', message: 'x', tabId: 't1' });
		reportAuthFailure({ sessionId: 'b', message: 'x', tabId: 't2' });

		resolveAuthOutage('claude-code');
		// Resumes are staggered so 30 agents don't spawn in one tick.
		vi.runAllTimers();

		expect(clearAgentError).toHaveBeenCalledWith('a', 't1');
		expect(clearAgentError).toHaveBeenCalledWith('b', 't2');
		expect(replayAfterAuth).toHaveBeenCalledWith('a', ['t1']);
		expect(replayAfterAuth).toHaveBeenCalledWith('b', ['t2']);
		expect(useAuthOutageStore.getState().outages).toEqual({});
	});

	it('staggers the resumes instead of spawning everything at once', () => {
		const agents = Array.from({ length: 5 }, (_, i) => agent({ id: `a${i}` }));
		seed(agents);
		agents.forEach((a) => reportAuthFailure({ sessionId: a.id, message: 'x', tabId: 't' }));

		resolveAuthOutage('claude-code');

		// Only the first agent goes immediately.
		expect(replayAfterAuth).toHaveBeenCalledTimes(1);
		vi.runAllTimers();
		expect(replayAfterAuth).toHaveBeenCalledTimes(5);
	});

	// An ended login can fail as a startup timeout, which waits on a backoff of up to
	// 30 minutes and is on no roster: the sign-in has to reach it too.
	it('sends waiting startup retries of the other agents on the same login', () => {
		seed([
			agent({ id: 'blocked' }),
			agent({ id: 'waiting' }),
			agent({ id: 'other-provider', toolType: 'codex' }),
			agent({ id: 'remote', sessionSshRemoteConfig: { enabled: true, remoteId: 'r1' } }),
		]);
		reportAuthFailure({ sessionId: 'blocked', message: 'x', tabId: 't1' });

		resolveAuthOutage('claude-code');

		expect(retryStartupOutagesNow).toHaveBeenCalledWith(new Set(['waiting']));
	});

	// Dismissing is not the same as finishing the login: we must not restart
	// agents on credentials that may still be expired.
	it('restarts nothing when dismissed without resuming', () => {
		seed([agent({ id: 'a' })]);
		reportAuthFailure({ sessionId: 'a', message: 'x', tabId: 't1' });

		resolveAuthOutage('claude-code', false);
		vi.runAllTimers();

		expect(clearAgentError).not.toHaveBeenCalled();
		expect(replayAfterAuth).not.toHaveBeenCalled();
		// The outage is closed either way - the prompt is gone.
		expect(useAuthOutageStore.getState().outages).toEqual({});
	});

	it('skips an agent deleted while the prompt was open', () => {
		seed([agent({ id: 'a' }), agent({ id: 'b' })]);
		reportAuthFailure({ sessionId: 'a', message: 'x', tabId: 't1' });
		reportAuthFailure({ sessionId: 'b', message: 'x', tabId: 't2' });

		seed([agent({ id: 'a' })]);
		resolveAuthOutage('claude-code');
		vi.runAllTimers();

		expect(replayAfterAuth).toHaveBeenCalledWith('a', ['t1']);
		expect(replayAfterAuth).not.toHaveBeenCalledWith('b', expect.anything());
	});

	it('clears the error for a pipeline-only agent even with no turn to replay', () => {
		seed([agent({ id: 'a' })]);
		reportAuthFailure({ sessionId: 'a', message: 'x', fromPipeline: true });

		resolveAuthOutage('claude-code');
		vi.runAllTimers();

		expect(clearAgentError).toHaveBeenCalledWith('a');
		expect(replayAfterAuth).toHaveBeenCalledWith('a', []);
	});

	it('does not replay a tab that was sent a new turn while the prompt was open', () => {
		seed([agent({ id: 'a' })]);
		reportAuthFailure({ sessionId: 'a', message: 'x', tabId: 'tab-1' });
		reportAuthFailure({ sessionId: 'a', message: 'x', tabId: 'tab-2' });

		noteBlockedTabDispatched('a', 'tab-1');
		resolveAuthOutage('claude-code');
		vi.runAllTimers();

		// The new turn owns tab-1's error now, so only the replayed tab is cleared.
		expect(clearAgentError).toHaveBeenCalledTimes(1);
		expect(clearAgentError).toHaveBeenCalledWith('a', 'tab-2');
		expect(replayAfterAuth).toHaveBeenCalledWith('a', ['tab-2']);
	});

	it('replays a tab whose new turn failed on the same credentials', () => {
		seed([agent({ id: 'a' })]);
		reportAuthFailure({ sessionId: 'a', message: 'x', tabId: 'tab-1' });

		noteBlockedTabDispatched('a', 'tab-1');
		reportAuthFailure({ sessionId: 'a', message: 'x', tabId: 'tab-1' });
		resolveAuthOutage('claude-code');
		vi.runAllTimers();

		expect(replayAfterAuth).toHaveBeenCalledWith('a', ['tab-1']);
	});

	it('is a no-op for an outage that is already gone', () => {
		expect(() => resolveAuthOutage('claude-code')).not.toThrow();
		expect(replayAfterAuth).not.toHaveBeenCalled();
	});
});

describe('releaseSwitchedAgent', () => {
	it('resumes only the switched agent and keeps the outage for the rest', () => {
		seed([agent({ id: 'a' }), agent({ id: 'b' })]);
		reportAuthFailure({ sessionId: 'a', message: 'x', tabId: 't1' });
		reportAuthFailure({ sessionId: 'b', message: 'x', tabId: 't2' });

		releaseSwitchedAgent('a');
		vi.runAllTimers();

		expect(clearAgentError.mock.calls).toEqual([['a', 't1']]);
		expect(replayAfterAuth.mock.calls).toEqual([['a', ['t1']]]);
		expect(useAuthOutageStore.getState().outages['claude-code'].blocked).toEqual([
			{ sessionId: 'b', tabIds: ['t2'], lastFailureAt: expect.any(Number) },
		]);
	});

	it('closes the outage when the last blocked agent switches', () => {
		seed([agent({ id: 'a' })]);
		reportAuthFailure({ sessionId: 'a', message: 'x', tabId: 't1' });

		releaseSwitchedAgent('a');

		expect(useAuthOutageStore.getState().outages).toEqual({});
	});

	it('leaves an outage that holds the agent for a tab on another provider', () => {
		seed([
			agent({
				id: 'a',
				aiTabs: [
					createMockAITab({ id: 't1' }),
					createMockAITab({ id: 't2', tabProvider: 'codex' }),
				],
			}),
		]);
		reportAuthFailure({ sessionId: 'a', message: 'x', tabId: 't1' });
		reportAuthFailure({ sessionId: 'a', message: 'x', tabId: 't2' });

		releaseSwitchedAgent('a');

		expect(replayAfterAuth.mock.calls).toEqual([['a', ['t1']]]);
		expect(Object.values(useAuthOutageStore.getState().outages)).toMatchObject([
			{ toolType: 'codex', blocked: [{ sessionId: 'a', tabIds: ['t2'] }] },
		]);
	});

	it('resumes an agent once when the outages of two accounts hold it', () => {
		const onAccount = (dir: string) =>
			agent({ id: 'a', customEnvVars: { CLAUDE_CONFIG_DIR: `/home/testuser/${dir}` } });
		seed([onAccount('.claude-a')]);
		reportAuthFailure({ sessionId: 'a', message: 'x', tabId: 't1' });
		seed([onAccount('.claude-b')]);
		reportAuthFailure({ sessionId: 'a', message: 'x', tabId: 't1' });
		expect(Object.keys(useAuthOutageStore.getState().outages)).toHaveLength(2);

		releaseSwitchedAgent('a');

		expect(useAuthOutageStore.getState().outages).toEqual({});
		expect(replayAfterAuth.mock.calls).toEqual([['a', ['t1']]]);
	});

	it('does not touch an agent that no outage is holding', () => {
		seed([agent({ id: 'a' }), agent({ id: 'b' })]);
		reportAuthFailure({ sessionId: 'a', message: 'x', tabId: 't1' });

		releaseSwitchedAgent('b');

		expect(clearAgentError).not.toHaveBeenCalled();
		expect(replayAfterAuth).not.toHaveBeenCalled();
		expect(useAuthOutageStore.getState().outages['claude-code'].blocked).toHaveLength(1);
	});
});

/**
 * A login the user asks for from the command palette, with nothing broken.
 *
 * It reuses the outage record on purpose (one login shell, one resume path), so
 * these guard the two places where reuse could hurt: the copy the modal keys
 * off, and a resume that must not disturb a healthy agent.
 */
describe('startManualReauth', () => {
	it('keeps a login with no tab scoped to the default provider', () => {
		seed([agent({ id: 'a', aiTabs: [createMockAITab({ tabProvider: 'codex' })] })]);
		expect(startManualReauth('a').providerKey).toBe('claude-code');
	});

	it('signs in the provider and account the named tab runs on', () => {
		const session = agent({
			id: 'a',
			customEnvVars: { CLAUDE_CONFIG_DIR: '/claude' },
			providerOverrides: {
				codex: { customPath: '/codex', customEnvVars: { CODEX_HOME: '/codex-home' } },
			},
			// The last turn ran on Claude; the tab has since been switched to Codex.
			aiTabs: [createMockAITab({ id: 't', tabProvider: 'codex', turnProvider: 'claude-code' })],
		});
		seed([session]);

		const { providerKey } = startManualReauth('a', 't');

		const outage = useAuthOutageStore.getState().outages[providerKey!];
		expect(providerKey).not.toBe(providerKeyForSession(session));
		expect(outage).toMatchObject({ toolType: 'codex', initiatedBy: 'user' });
		expect(outage.host).toMatchObject({
			toolType: 'codex',
			customPath: '/codex',
			customEnvVars: { CODEX_HOME: '/codex-home' },
		});
	});

	it('opens an outage the modal can describe as a user-initiated login', () => {
		seed([agent({ id: 'a' })]);

		const { providerKey } = startManualReauth('a');

		expect(providerKey).toBe('claude-code');
		const outage = useAuthOutageStore.getState().outages['claude-code'];
		expect(outage.initiatedBy).toBe('user');
		expect(outage.message).toBe('');
		// No turn died, so there is nothing to replay for it.
		expect(outage.blocked).toEqual([{ sessionId: 'a', tabIds: [] }]);
	});

	it('routes an SSH agent to its own remote credential store', () => {
		const remote = agent({
			id: 'r',
			sessionSshRemoteConfig: { enabled: true, remoteId: 'remote-1' },
		});
		seed([remote]);

		const { providerKey } = startManualReauth('r');

		expect(providerKey).toBe(providerKeyForSession(remote));
		expect(useAuthOutageStore.getState().outages[providerKey!].sshRemoteId).toBe('remote-1');
	});

	it('ignores an agent that no longer exists', () => {
		expect(startManualReauth('gone')).toEqual({ providerKey: null });
		expect(useAuthOutageStore.getState().outages).toEqual({});
	});

	// Credentials expiring while the user reaches for the palette must not
	// produce a second dialog describing the same login.
	it('joins a failure outage already on screen instead of replacing it', () => {
		seed([agent({ id: 'a' }), agent({ id: 'b' })]);
		reportAuthFailure({ sessionId: 'a', message: 'OAuth token has expired.', tabId: 't1' });

		startManualReauth('b');

		const outage = useAuthOutageStore.getState().outages['claude-code'];
		expect(outage.initiatedBy).toBe('failure');
		expect(outage.message).toBe('OAuth token has expired.');
		// The agent the user signed in from is on the roster, so resume covers it.
		expect(outage.blocked).toEqual([
			{ sessionId: 'a', tabIds: ['t1'], lastFailureAt: expect.any(Number) },
			{ sessionId: 'b', tabIds: [] },
		]);
	});

	// The other order: the login was started by hand, then a real failure landed
	// on it. It IS a recovery now, and the dialog has to say so.
	it('upgrades to a failure outage when a real failure joins it', () => {
		seed([agent({ id: 'a' }), agent({ id: 'b' })]);
		startManualReauth('a');

		reportAuthFailure({ sessionId: 'b', message: 'OAuth token has expired.', tabId: 't2' });

		const outage = useAuthOutageStore.getState().outages['claude-code'];
		expect(outage.initiatedBy).toBe('failure');
		expect(outage.message).toBe('OAuth token has expired.');
		expect(outage.blocked).toEqual([
			{ sessionId: 'a', tabIds: [] },
			{ sessionId: 'b', tabIds: ['t2'], lastFailureAt: expect.any(Number) },
		]);
	});

	// clearAgentError forces the session to 'idle'. On a healthy agent that is
	// mid-turn in another tab, that reports a running turn as finished.
	it('leaves a healthy agent alone when the manual login finishes', () => {
		seed([agent({ id: 'a' })]);
		startManualReauth('a');

		resolveAuthOutage('claude-code');
		vi.runAllTimers();

		expect(clearAgentError).not.toHaveBeenCalled();
		expect(replayAfterAuth).toHaveBeenCalledWith('a', []);
		expect(useAuthOutageStore.getState().outages).toEqual({});
	});

	// An agent that IS in the error state still needs its held queue released,
	// even when the login was started by hand rather than by the failure.
	it('still clears the error for a blocked agent on a manual login', () => {
		seed([
			agent({
				id: 'a',
				agentError: {
					type: 'auth_expired',
					message: 'OAuth token has expired.',
					recoverable: true,
					agentId: 'claude-code',
				},
			}),
		]);
		startManualReauth('a');

		resolveAuthOutage('claude-code');
		vi.runAllTimers();

		expect(clearAgentError).toHaveBeenCalledWith('a');
	});
});
