/**
 * Tests for agentAccountSwitch - the renderer half of moving an agent onto
 * another provider account.
 *
 * Covers what the store write depends on: refusing an agent whose credential a
 * switch cannot change, refusing mid-turn but not while a retry is merely
 * scheduled, carrying each open conversation BEFORE the env changes, and the
 * env/stamp the agent ends up with.
 */

import { describe, it, expect, vi, beforeEach, afterEach, type MockInstance } from 'vitest';
import {
	loadAgentAccountContext,
	switchAgentAccount,
} from '../../../renderer/services/agentAccountSwitch';
import { updateSessionWith, useSessionStore } from '../../../renderer/stores/sessionStore';
import { useSettingsStore } from '../../../renderer/stores/settingsStore';
import { useRetryStore, type RetryEntry } from '../../../renderer/stores/retryStore';
import {
	noteBlockedTabDispatched,
	reportAuthFailure,
	resolveAuthOutage,
	useAuthOutageStore,
	type AuthOutage,
} from '../../../renderer/stores/authOutageStore';
import { signInAfterError } from '../../../renderer/services/signInPrompt';
import { resolveAgentAccountDir } from '../../../shared/agentAccountDir';
import { createMockAITab, createMockSession } from '../../helpers';
import { pairedStationFields } from '../../helpers/mockSession';
import type { Session } from '../../../renderer/types';

const HOME = '/home/testuser';

function seed(overrides: Partial<Session> = {}): Session {
	const session = createMockSession({
		id: 's1',
		name: 'Builder',
		cwd: '/work/project',
		aiTabs: [
			createMockAITab({ id: 't1', agentSessionId: 'conv-1' }),
			createMockAITab({ id: 't2', agentSessionId: 'conv-1' }),
			createMockAITab({ id: 't3', agentSessionId: null }),
		],
		customEnvVars: { CLAUDE_CONFIG_DIR: `${HOME}/.claude-a`, KEEP: '1' },
		claudeInteractive: { mode: 'api', modeReason: 'limit', lastUsageSnapshotKey: 'old' },
		...overrides,
	});
	useSessionStore.setState({ sessions: [session], activeSessionId: session.id });
	return session;
}

/** The outages that hold the agent, newest first. Each account has its own. */
function heldBy(): AuthOutage[] {
	return Object.values(useAuthOutageStore.getState().outages)
		.filter((outage) => outage.blocked.some((agent) => agent.sessionId === 's1'))
		.sort((a, b) => b.startedAt - a.startedAt);
}

function resolveHeldOutages(): void {
	heldBy().forEach((outage) => resolveAuthOutage(outage.providerKey));
}

function current(): Session {
	return useSessionStore.getState().sessions[0];
}

beforeEach(() => {
	vi.mocked(window.maestro.agents.getCustomEnvVars).mockResolvedValue(null);
	vi.mocked(window.maestro.agents.carryProviderSession).mockReset().mockResolvedValue('copied');
	vi.mocked(window.maestro.agents.getProviderAccounts)
		.mockReset()
		.mockResolvedValue([
			{ accountKey: `${HOME}/.claude`, signedIn: true },
			{ accountKey: `${HOME}/.claude-a`, signedIn: true },
			{ accountKey: `${HOME}/.claude-b`, signedIn: true },
			{ accountKey: `${HOME}/.claude-z`, signedIn: true },
		]);
	// The main process resolves the live account; by default it reads the session's own var.
	vi.mocked(window.maestro.agents.resolveAccountDir)
		.mockReset()
		.mockImplementation(
			async ({ customEnvVars }) => customEnvVars?.CLAUDE_CONFIG_DIR ?? `${HOME}/.claude`
		);
	vi.mocked(window.maestro.sessions.setMany).mockReset().mockResolvedValue(true);
	useSettingsStore.setState({ shellEnvVars: {} });
	useRetryStore.setState({ retries: {}, outages: {} });
	useAuthOutageStore.setState({ outages: {} });
	(window.maestro as unknown as Record<string, unknown>).agentError = {
		clearError: vi.fn().mockResolvedValue(undefined),
	};
});

describe('switchAgentAccount', () => {
	it('takes the agent off an auth outage only when it lands on another account', async () => {
		seed();
		reportAuthFailure({ sessionId: 's1', message: 'expired' });
		const blocked = () => heldBy().length;

		// Same account: still the login that was rejected.
		await switchAgentAccount('s1', `${HOME}/.claude-a`);
		expect(blocked()).toBe(1);

		vi.mocked(window.maestro.agents.carryProviderSession).mockRejectedValueOnce(
			new Error('EACCES')
		);
		await switchAgentAccount('s1', `${HOME}/.claude-b`);
		expect(blocked()).toBe(1);

		await switchAgentAccount('s1', `${HOME}/.claude-b`);
		expect(blocked()).toBe(0);
	});

	it('carries each distinct conversation, then points the agent at the new dir', async () => {
		seed();
		const result = await switchAgentAccount('s1', `${HOME}/.claude-b/`);

		expect(result).toEqual({ ok: true, missingConversations: 0 });
		expect(window.maestro.agents.carryProviderSession).toHaveBeenCalledTimes(1);
		expect(window.maestro.agents.carryProviderSession).toHaveBeenCalledWith({
			toolType: 'claude-code',
			fromAccountKey: `${HOME}/.claude-a`,
			toAccountKey: `${HOME}/.claude-b`,
			sessionId: 'conv-1',
			cwd: '/work/project',
		});
		expect(current().customEnvVars).toEqual({ CLAUDE_CONFIG_DIR: `${HOME}/.claude-b`, KEEP: '1' });
		// The stamp and the sticky limit both described the account being left.
		expect(current().claudeInteractive).toEqual({
			mode: 'api',
			modeReason: 'auto',
			lastUsageSnapshotKey: undefined,
		});
	});

	it('counts conversations whose transcript could not be found', async () => {
		seed();
		vi.mocked(window.maestro.agents.carryProviderSession).mockResolvedValue('missing');
		const result = await switchAgentAccount('s1', `${HOME}/.claude-b`);
		expect(result).toEqual({ ok: true, missingConversations: 1 });
	});

	it('leaves the agent untouched when a carry fails', async () => {
		seed();
		vi.mocked(window.maestro.agents.carryProviderSession).mockRejectedValue(new Error('EACCES'));
		const result = await switchAgentAccount('s1', `${HOME}/.claude-b`);
		expect(result).toEqual({
			ok: false,
			error: 'Could not carry the conversation to the new account: EACCES',
		});
		expect(current().customEnvVars?.CLAUDE_CONFIG_DIR).toBe(`${HOME}/.claude-a`);
	});

	it('drops a parked copy of the config-dir var once a live one is written', async () => {
		seed({ customEnvVarsDisabled: { CLAUDE_CONFIG_DIR: `${HOME}/.claude-z`, OTHER: 'x' } });
		await switchAgentAccount('s1', `${HOME}/.claude-b`);
		expect(current().customEnvVarsDisabled).toEqual({ OTHER: 'x' });
	});

	it('is a no-op when the agent is already on that account', async () => {
		seed();
		const result = await switchAgentAccount('s1', `${HOME}/.claude-a`);
		expect(result).toEqual({ ok: true, unchanged: true, missingConversations: 0 });
		expect(window.maestro.agents.carryProviderSession).not.toHaveBeenCalled();
	});

	it('saves the live record when already on that account, so a stale stored pin cannot outlive it', async () => {
		// The renderer ran on the target while the stored agent still named the old
		// dir: "already on that account" used to return without writing anything.
		seed({ customEnvVarsDisabled: { CLAUDE_CONFIG_DIR: `${HOME}/.claude-z`, OTHER: 'x' } });
		const result = await switchAgentAccount('s1', `${HOME}/.claude-a`);
		expect(result).toEqual({ ok: true, unchanged: true, missingConversations: 0 });
		expect(window.maestro.sessions.setMany).toHaveBeenCalledTimes(1);
		const [[saved], removed] = vi.mocked(window.maestro.sessions.setMany).mock.calls[0];
		expect(saved).toMatchObject({
			id: 's1',
			customEnvVars: { CLAUDE_CONFIG_DIR: `${HOME}/.claude-a`, KEEP: '1' },
			customEnvVarsDisabled: { OTHER: 'x' },
		});
		expect(removed).toEqual([]);
	});

	it('does not pin an agent that inherits the account it is already on', async () => {
		seed({ customEnvVars: undefined });
		vi.mocked(window.maestro.agents.resolveAccountDir).mockResolvedValue(`${HOME}/.claude-b`);
		const result = await switchAgentAccount('s1', `${HOME}/.claude-b`);
		expect(result).toMatchObject({ ok: true, unchanged: true });
		expect(current().customEnvVars).toBeUndefined();
	});

	it('has the new account on disk before it reports the switch done', async () => {
		seed();
		await switchAgentAccount('s1', `${HOME}/.claude-b`);
		const [[saved]] = vi.mocked(window.maestro.sessions.setMany).mock.calls[0];
		expect(saved).toMatchObject({
			id: 's1',
			customEnvVars: { CLAUDE_CONFIG_DIR: `${HOME}/.claude-b`, KEEP: '1' },
		});
	});

	it.each([
		['refuses', () => Promise.resolve(false)],
		['throws', () => Promise.reject(new Error('EIO'))],
	])('reports a switch the store %s to save', async (_how, save) => {
		seed();
		vi.mocked(window.maestro.sessions.setMany).mockImplementation(save);
		const result = await switchAgentAccount('s1', `${HOME}/.claude-b`);
		expect(result).toEqual({ ok: false, error: expect.stringMatching(/could not be saved/) });
	});

	it('releases an agent whose save failed once the retry saves the same account', async () => {
		seed();
		reportAuthFailure({ sessionId: 's1', message: 'expired' });
		const blocked = () => heldBy().length;
		vi.mocked(window.maestro.sessions.setMany).mockResolvedValueOnce(false);

		const failed = await switchAgentAccount('s1', `${HOME}/.claude-b`);
		expect(failed.ok).toBe(false);
		expect(blocked()).toBe(1);

		// The live env already names B, so the retry takes the unchanged path and saves.
		const retried = await switchAgentAccount('s1', `${HOME}/.claude-b`);
		expect(retried).toMatchObject({ ok: true, unchanged: true });
		expect(blocked()).toBe(0);
	});

	it('keeps an agent blocked when a default-account write changes nothing', async () => {
		// The agent inherits the default dir, so selecting the default is a write that
		// moves no account: the login that was rejected is still the one in use.
		seed({ customEnvVars: undefined });
		reportAuthFailure({ sessionId: 's1', message: 'expired' });
		const blocked = () => heldBy().length;

		const result = await switchAgentAccount('s1', `${HOME}/.claude`);
		expect(result).toEqual({ ok: true, missingConversations: 0 });
		expect(blocked()).toBe(1);
	});

	it('does not let a failed default-account save release the agent on retry', async () => {
		seed({ customEnvVars: undefined });
		// A blank override resolves to the default dir, as the main process does.
		vi.mocked(window.maestro.agents.resolveAccountDir).mockImplementation(
			async ({ customEnvVars }) => customEnvVars?.CLAUDE_CONFIG_DIR || `${HOME}/.claude`
		);
		reportAuthFailure({ sessionId: 's1', message: 'expired' });
		const blocked = () => heldBy().length;
		vi.mocked(window.maestro.sessions.setMany).mockResolvedValueOnce(false);

		const failed = await switchAgentAccount('s1', `${HOME}/.claude`);
		expect(failed.ok).toBe(false);

		// The default account never changed, so the retry is the same rejected login.
		const retried = await switchAgentAccount('s1', `${HOME}/.claude`);
		expect(retried.ok).toBe(true);
		expect(blocked()).toBe(1);
	});

	it('does not release an outage that starts after a save failed outside it', async () => {
		seed();
		const now = vi.spyOn(Date, 'now');
		now.mockReturnValue(1_000);
		vi.mocked(window.maestro.sessions.setMany).mockResolvedValueOnce(false);
		// No outage holds the agent while the move's save fails.
		await switchAgentAccount('s1', `${HOME}/.claude-b`);

		now.mockReturnValue(2_000);
		reportAuthFailure({ sessionId: 's1', message: 'expired' });
		const blocked = () => heldBy().length;

		// The live account is already B, so this is the rejected login again.
		await switchAgentAccount('s1', `${HOME}/.claude-b`);
		expect(blocked()).toBe(1);
		now.mockRestore();
	});

	it('does not let a save failure from an earlier outage release a later one', async () => {
		seed();
		const now = vi.spyOn(Date, 'now');
		now.mockReturnValue(1_000);
		reportAuthFailure({ sessionId: 's1', message: 'expired' });
		vi.mocked(window.maestro.sessions.setMany).mockResolvedValueOnce(false);
		await switchAgentAccount('s1', `${HOME}/.claude-b`);

		// The first outage ends without the agent being repaired, and a new one opens.
		useAuthOutageStore.setState({ outages: {} });
		now.mockReturnValue(2_000);
		reportAuthFailure({ sessionId: 's1', message: 'expired again' });
		const blocked = () => heldBy().length;

		await switchAgentAccount('s1', `${HOME}/.claude-b`);
		expect(blocked()).toBe(1);
		now.mockRestore();
	});

	describe('when the new account rejects a turn while the save is pending', () => {
		const outage = () => heldBy()[0];
		let now: MockInstance<typeof Date.now>;

		beforeEach(() => {
			now = vi.spyOn(Date, 'now').mockReturnValue(1_000);
		});
		afterEach(() => {
			now.mockRestore();
		});

		/** The save settles as `saved` after B has rejected a turn and opened its own outage. */
		function rejectDuringSave(saved: boolean): void {
			vi.mocked(window.maestro.sessions.setMany).mockImplementationOnce(async () => {
				resolveHeldOutages();
				now.mockReturnValue(2_000);
				reportAuthFailure({ sessionId: 's1', message: 'B rejected' });
				return saved;
			});
		}

		it.each([
			['the old outage was resumed', true],
			['no outage held the agent before', false],
		])('keeps the new outage when the save succeeds and %s', async (_when, heldBefore) => {
			seed();
			if (heldBefore) reportAuthFailure({ sessionId: 's1', message: 'A expired' });
			rejectDuringSave(true);

			const result = await switchAgentAccount('s1', `${HOME}/.claude-b`);
			expect(result.ok).toBe(true);
			expect(outage()).toMatchObject({ startedAt: 2_000, message: 'B rejected' });
		});

		it.each([
			['the old outage was resumed', true],
			['no outage held the agent before', false],
		])(
			'keeps the new outage on a retry after the save failed and %s',
			async (_when, heldBefore) => {
				seed();
				if (heldBefore) reportAuthFailure({ sessionId: 's1', message: 'A expired' });
				rejectDuringSave(false);

				const failed = await switchAgentAccount('s1', `${HOME}/.claude-b`);
				expect(failed.ok).toBe(false);

				// The live account is already B, so this is the rejected login again.
				const retried = await switchAgentAccount('s1', `${HOME}/.claude-b`);
				expect(retried).toMatchObject({ ok: true, unchanged: true });
				expect(outage()).toMatchObject({ startedAt: 2_000, message: 'B rejected' });
			}
		);

		// The old outage never closed, so the new rejection joins it and the outage
		// keeps its first start time.
		describe('and the old outage is still open', () => {
			/** Another client sends the failed message again, now on B. */
			function resend(rejected: boolean): void {
				noteBlockedTabDispatched('s1', 't1');
				now.mockReturnValue(2_000);
				if (rejected) reportAuthFailure({ sessionId: 's1', message: 'B rejected', tabId: 't1' });
			}

			beforeEach(() => {
				seed();
				reportAuthFailure({ sessionId: 's1', message: 'A expired', tabId: 't1' });
			});

			it.each([true, false])('keeps the agent blocked when the save returns %s', async (saved) => {
				vi.mocked(window.maestro.sessions.setMany).mockImplementationOnce(async () => {
					resend(true);
					return saved;
				});
				await switchAgentAccount('s1', `${HOME}/.claude-b`);
				if (!saved) await switchAgentAccount('s1', `${HOME}/.claude-b`);
				expect(outage()?.blocked).toEqual([
					{ sessionId: 's1', tabIds: ['t1'], lastFailureAt: 2_000 },
				]);
			});

			it('keeps the agent blocked when B rejects it between a failed save and the retry', async () => {
				vi.mocked(window.maestro.sessions.setMany).mockResolvedValueOnce(false);
				await switchAgentAccount('s1', `${HOME}/.claude-b`);
				resend(true);
				await switchAgentAccount('s1', `${HOME}/.claude-b`);
				expect(outage()?.blocked).toHaveLength(1);
			});

			it('releases the agent on the retry when Sign in was pressed on the old error', async () => {
				vi.mocked(window.maestro.sessions.setMany).mockResolvedValueOnce(false);
				await switchAgentAccount('s1', `${HOME}/.claude-b`);
				// The button reopens the prompt for a rejection already on the roster.
				now.mockReturnValue(2_000);
				signInAfterError('s1', 't1');
				expect(outage()?.blocked).toHaveLength(1);

				await switchAgentAccount('s1', `${HOME}/.claude-b`);
				expect(outage()).toBeUndefined();
			});

			it('still releases the agent when the new turn is not rejected', async () => {
				vi.mocked(window.maestro.sessions.setMany).mockImplementationOnce(async () => {
					resend(false);
					return true;
				});
				await switchAgentAccount('s1', `${HOME}/.claude-b`);
				expect(outage()).toBeUndefined();
			});
		});
	});

	it('refuses an agent that bills an API key', async () => {
		seed({ customEnvVars: { ANTHROPIC_API_KEY: 'sk-1' } });
		const result = await switchAgentAccount('s1', `${HOME}/.claude-b`);
		expect(result.ok).toBe(false);
		expect(current().customEnvVars).toEqual({ ANTHROPIC_API_KEY: 'sk-1' });
	});

	it('refuses mid-turn, but not while a retry is only scheduled', async () => {
		const busyTab = createMockAITab({ id: 't1', agentSessionId: 'conv-1', state: 'busy' });
		seed({ aiTabs: [busyTab] });
		const refused = await switchAgentAccount('s1', `${HOME}/.claude-b`);
		expect(refused).toEqual({ ok: false, error: expect.stringMatching(/middle of a turn/) });

		useRetryStore.setState({
			retries: { 's1:t1': { status: 'scheduled' } as unknown as RetryEntry },
		});
		const allowed = await switchAgentAccount('s1', `${HOME}/.claude-b`);
		expect(allowed.ok).toBe(true);
	});
});

describe('loadAgentAccountContext', () => {
	it('reports the current account and the identities main found', async () => {
		const session = seed();
		const identities = [{ accountKey: `${HOME}/.claude-b`, email: 'b@x.com', signedIn: true }];
		vi.mocked(window.maestro.agents.getProviderAccounts).mockResolvedValue(identities);

		await expect(loadAgentAccountContext(session)).resolves.toEqual({
			blocker: null,
			currentAccountKey: `${HOME}/.claude-a`,
			identities,
		});
	});

	it('returns the blocker without listing accounts for an SSH agent', async () => {
		const session = seed({
			sessionSshRemoteConfig: { enabled: true, remoteId: 'r1', workingDirOverride: undefined },
		});
		const context = await loadAgentAccountContext(session);
		expect(context.blocker).toMatch(/SSH/);
		expect(window.maestro.agents.getProviderAccounts).not.toHaveBeenCalled();
	});

	it("does not offer this computer's accounts to an agent on a paired station", async () => {
		const context = await loadAgentAccountContext(seed(pairedStationFields()));
		expect(context.blocker).toMatch(/another machine/);
		expect(window.maestro.agents.getProviderAccounts).not.toHaveBeenCalled();
	});
});

describe('switchAgentAccount hardening', () => {
	it('refuses a target directory Maestro does not list', async () => {
		seed();
		const result = await switchAgentAccount('s1', `${HOME}/not-an-account`);
		expect(result.ok).toBe(false);
		expect(window.maestro.agents.carryProviderSession).not.toHaveBeenCalled();
		expect(current().customEnvVars?.CLAUDE_CONFIG_DIR).toBe(`${HOME}/.claude-a`);
	});

	it('writes a blank config-dir var to select the default account, even with no global value', async () => {
		seed();
		const result = await switchAgentAccount('s1', `${HOME}/.claude`);
		expect(result.ok).toBe(true);
		expect(current().customEnvVars).toEqual({ CLAUDE_CONFIG_DIR: '', KEEP: '1' });
	});

	it('expands a home-relative configured dir before comparing it with the target', async () => {
		seed({ customEnvVars: { CLAUDE_CONFIG_DIR: '~/.claude-b', KEEP: '1' } });
		// The main process expands `~` when it resolves the live account dir.
		vi.mocked(window.maestro.agents.resolveAccountDir).mockResolvedValue(`${HOME}/.claude-b`);
		const result = await switchAgentAccount('s1', `${HOME}/.claude-b`);
		expect(result).toEqual({ ok: true, unchanged: true, missingConversations: 0 });
	});

	it('clears the conversation of a tab whose transcript did not carry', async () => {
		seed();
		vi.mocked(window.maestro.agents.carryProviderSession).mockResolvedValue('missing');
		await switchAgentAccount('s1', `${HOME}/.claude-b`);
		expect(current().aiTabs.map((tab) => tab.agentSessionId)).toEqual([null, null, null]);
	});

	it('carries transcripts when the agent inherits a nondefault account from the launch env', async () => {
		seed({
			customEnvVars: { KEEP: '1' },
			aiTabs: [createMockAITab({ id: 't1', agentSessionId: 'conv-inherited' })],
		});
		vi.mocked(window.maestro.agents.resolveAccountDir).mockResolvedValue(`${HOME}/.claude-a`);
		const result = await switchAgentAccount('s1', `${HOME}/.claude-b`);
		expect(result).toEqual({ ok: true, missingConversations: 0 });
		expect(window.maestro.agents.carryProviderSession).toHaveBeenCalledWith(
			expect.objectContaining({
				fromAccountKey: `${HOME}/.claude-a`,
				toAccountKey: `${HOME}/.claude-b`,
				sessionId: 'conv-inherited',
			})
		);
	});

	it('clears a missing conversation held by an AI member of a snoozed group', async () => {
		seed({
			aiTabs: [],
			snoozedTabs: [
				{
					type: 'group',
					id: 'grp',
					unifiedIndex: 0,
					snoozedAt: 1,
					wakeAt: 2,
					members: [
						{ type: 'ai', tab: createMockAITab({ id: 'g-ai', agentSessionId: 'conv-gone' }) },
					],
				} as never,
			],
		});
		vi.mocked(window.maestro.agents.carryProviderSession).mockResolvedValueOnce('missing');
		const result = await switchAgentAccount('s1', `${HOME}/.claude-b`);
		expect(result).toEqual({ ok: true, missingConversations: 1 });
		const group = current().snoozedTabs?.[0] as unknown as {
			members: Array<{ tab: { agentSessionId: string | null } }>;
		};
		expect(group.members[0].tab.agentSessionId).toBeNull();
	});

	it('carries the conversation of a snoozed AI tab too', async () => {
		seed({
			snoozedTabs: [
				{
					type: 'ai',
					id: 'snz',
					unifiedIndex: 0,
					snoozedAt: 1,
					wakeAt: 2,
					tab: createMockAITab({ id: 'snz-tab', agentSessionId: 'conv-snoozed' }),
				} as never,
			],
		});
		await switchAgentAccount('s1', `${HOME}/.claude-b`);
		expect(window.maestro.agents.carryProviderSession).toHaveBeenCalledWith(
			expect.objectContaining({ sessionId: 'conv-snoozed' })
		);
	});

	it('writes the blank default override even when the reported account already matches', async () => {
		seed({ customEnvVars: { CLAUDE_CONFIG_DIR: '', KEEP: '1' } });
		const result = await switchAgentAccount('s1', `${HOME}/.claude`);
		expect(result).toEqual({ ok: true, missingConversations: 0 });
		expect(current().customEnvVars).toEqual({ CLAUDE_CONFIG_DIR: '', KEEP: '1' });
	});

	it('refuses to commit a conversation that started during the copies', async () => {
		seed();
		vi.mocked(window.maestro.agents.carryProviderSession).mockImplementation(async () => {
			// A resume that starts while the transcripts copy adds a conversation the copy never saw.
			updateSessionWith('s1', (s) => ({
				...s,
				aiTabs: [...s.aiTabs, createMockAITab({ id: 't4', agentSessionId: 'conv-late' })],
			}));
			return 'copied';
		});
		const result = await switchAgentAccount('s1', `${HOME}/.claude-b`);
		expect(result.ok).toBe(false);
		expect(current().customEnvVars?.CLAUDE_CONFIG_DIR).toBe(`${HOME}/.claude-a`);
	});
});

describe('switchAgentAccount off the default account while Settings names another', () => {
	// Settings -> Environment points every agent at `.claude-a`, and this agent
	// cancels it with a blank: its process runs on the default dir, so that is
	// where its transcripts are. The main process is backed by the real resolver.
	const GLOBAL = { CLAUDE_CONFIG_DIR: `${HOME}/.claude-a` };
	const isDefaultDir = (key: string) => /[\\/]\.claude$/.test(key);

	beforeEach(() => {
		useSettingsStore.setState({ shellEnvVars: GLOBAL });
		vi.mocked(window.maestro.agents.resolveAccountDir).mockImplementation(
			async (input) =>
				resolveAgentAccountDir(input, { globalShellEnvVars: GLOBAL, env: {}, homeDir: HOME }) ??
				null
		);
		// A transcript copies only from the dir that holds it.
		vi.mocked(window.maestro.agents.carryProviderSession).mockImplementation(async (input) =>
			isDefaultDir(input.fromAccountKey) ? 'copied' : 'missing'
		);
	});

	it('switches to the account Settings names instead of reporting it unchanged', async () => {
		seed({ customEnvVars: { CLAUDE_CONFIG_DIR: '', KEEP: '1' } });
		const result = await switchAgentAccount('s1', `${HOME}/.claude-a`);
		expect(result).toEqual({ ok: true, missingConversations: 0 });
		expect(window.maestro.agents.carryProviderSession).toHaveBeenCalledWith(
			expect.objectContaining({ toAccountKey: `${HOME}/.claude-a`, sessionId: 'conv-1' })
		);
		expect(current().customEnvVars).toEqual({ CLAUDE_CONFIG_DIR: `${HOME}/.claude-a`, KEEP: '1' });
	});

	it('carries from the default dir to a third account and keeps every conversation', async () => {
		seed({ customEnvVars: { CLAUDE_CONFIG_DIR: '', KEEP: '1' } });
		const result = await switchAgentAccount('s1', `${HOME}/.claude-b`);
		expect(result).toEqual({ ok: true, missingConversations: 0 });
		const [[carry]] = vi.mocked(window.maestro.agents.carryProviderSession).mock.calls;
		expect(isDefaultDir(carry.fromAccountKey)).toBe(true);
		expect(current().aiTabs.map((tab) => tab.agentSessionId)).toEqual(['conv-1', 'conv-1', null]);
		expect(current().customEnvVars?.CLAUDE_CONFIG_DIR).toBe(`${HOME}/.claude-b`);
	});
});
