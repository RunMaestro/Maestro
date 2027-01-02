/**
 * @file dispatch.test.ts
 * @description Tests for the `maestro-cli dispatch` command
 *
 * `dispatch` is the dedicated desktop-handoff verb. It returns addressable
 * tab/session IDs so external consumers (Maestro-Discord, Cue) can address
 * the same tab on follow-up calls.
 */

import { describe, it, expect, vi, beforeEach, afterEach, type MockInstance } from 'vitest';
import {
	installCliProcessSpies,
	type CliProcessSpies,
	mockMaestroClientWith,
} from '../helpers/cliCommandHarness';
import {
	MaestroNotRunningError,
	MAESTRO_NOT_RUNNING_MESSAGE,
} from '../../../cli/services/maestro-not-running';
import {
	CALLER_RUN_UNAVAILABLE_CODE,
	CALLER_RUN_UNAVAILABLE_HINT,
	CallerRunUnavailableError,
} from '../../../cli/services/caller-run-unavailable';
import type * as MaestroClientModule from '../../../cli/services/maestro-client';

vi.mock('../../../cli/services/maestro-client', async (importOriginal) => {
	const actual = await importOriginal<typeof MaestroClientModule>();
	return {
		...actual,
		withMaestroClient: vi.fn(),
	};
});

// A hosted agent's local id takes the `peer:agent` route; the host link is the seam.
vi.mock('../../../cli/services/peer-resolver', async (importOriginal) => ({
	...(await importOriginal<typeof import('../../../cli/services/peer-resolver')>()),
	resolvePeerAgent: vi.fn(),
}));

vi.mock('../../../cli/services/storage', () => ({
	resolveAgentId: vi.fn(),
	getSessionById: vi.fn(() => undefined),
	readSettingValue: vi.fn(),
	readLiveSessions: vi.fn(() => []),
	readGroups: vi.fn(() => []),
	readSettings: vi.fn(() => ({})),
	readSshRemotes: vi.fn(() => []),
	resolveSshRemoteId: vi.fn((ref: string) => {
		throw new Error(`SSH remote not found: ${ref}`);
	}),
}));

// The consult budget is a file under the Maestro data directory. The real rule
// runs against a temp directory in services/consult-budget-guard.test.ts; here
// the guard is a mock, so no dispatch in this suite touches the live counter.
vi.mock('../../../cli/services/consult-budget-guard', () => ({
	admitCliConsult: vi.fn(),
}));

import { dispatch, runDispatch } from '../../../cli/commands/dispatch';
import { PeerResolveError, resolvePeerAgent } from '../../../cli/services/peer-resolver';
import { ExitCode } from '../../../cli/exit-codes';
import { withMaestroClient } from '../../../cli/services/maestro-client';
import {
	resolveAgentId,
	getSessionById,
	readSettingValue,
	readLiveSessions,
	readGroups,
	readSettings,
	readSshRemotes,
} from '../../../cli/services/storage';
import { admitCliConsult } from '../../../cli/services/consult-budget-guard';
import { CONSULT_BUDGET_EXHAUSTED_CODE } from '../../../shared/consultBudget';
import { isolateAgentEnv } from '../../helpers/agentEnvIsolation';
import { AGENT_MODES, agentModeFields, type AgentMode } from '../../helpers/mockSession';
import {
	CALLER_AGENT_ID_ENV_VAR,
	CALLER_TAB_ID_ENV_VAR,
	DISPATCH_CALLBACK_TURN_RULE,
} from '../../../shared/agentDelegation';
import { HOSTED_TURN_ENV_VAR } from '../../../shared/maestro-lib/agents/lift-pointer';

/** A target not found here is looked up among the linked agents before it is refused. */
const LINKS_READ = { type: 'federation_command', action: 'agent-links' };

/** Everything the command sends to the desktop, which answers each with a refusal. */
function recordSent(): unknown[] {
	const sent: unknown[] = [];
	vi.mocked(withMaestroClient).mockImplementation(async (action) =>
		action({
			sendCommand: async (message: unknown) => {
				sent.push(message);
				return { success: false };
			},
		} as never)
	);
	return sent;
}

const AGENT_LINKS = [
	{
		id: 'l1',
		computer: 'Desk',
		pairedAs: 'station',
		allowed: true,
		status: 'on',
		agents: [{ id: 'far-agent-1', name: 'Builder', toolType: 'codex' }],
	},
];

/** The place in the chain the guard hands the dispatch target by default. */
const TARGET_CHAIN = { chainId: 'chain-under-test', depth: 1 };

describe('dispatch command', () => {
	// The caller identity is read from the environment, and the suite runs in
	// whatever shell launched it - inside a Maestro agent that is a real id.
	isolateAgentEnv([CALLER_AGENT_ID_ENV_VAR, CALLER_TAB_ID_ENV_VAR, HOSTED_TURN_ENV_VAR]);

	let spies: CliProcessSpies;
	let consoleSpy: CliProcessSpies['consoleSpy'];
	let processExitSpy: CliProcessSpies['processExitSpy'];

	beforeEach(() => {
		vi.clearAllMocks();
		spies = installCliProcessSpies({ exitBehavior: 'noop', spyError: false });
		({ consoleSpy, processExitSpy: processExitSpy } = spies);
		vi.mocked(admitCliConsult).mockReturnValue({ allowed: true, chain: TARGET_CHAIN });
	});

	it("refuses a target off the host from a hosted agent's turn, by name", async () => {
		process.env[HOSTED_TURN_ENV_VAR] = '1';
		const sent = recordSent();
		vi.mocked(resolveAgentId).mockImplementation(() => {
			throw new Error('Agent not found: laptop');
		});
		const local = await runDispatch('laptop', 'Hello', {});
		expect(local).toMatchObject({ success: false, code: 'TARGET_OFF_HOST' });
		expect(local.error).toContain('"laptop" is not an agent on this host');
		const peer = await runDispatch('laptop-box:agent-1', 'Hello', {});
		expect(peer).toMatchObject({ success: false, code: 'TARGET_OFF_HOST' });
		// Only the peer route looks: this miss has no not-found code, as an ambiguous one has none.
		expect(sent).toEqual([LINKS_READ]);
		expect(resolvePeerAgent).not.toHaveBeenCalled();
		expect(admitCliConsult).not.toHaveBeenCalled();
	});

	describe("a hosted agent's turn and a peer its host has", () => {
		beforeEach(() => {
			process.env[HOSTED_TURN_ENV_VAR] = '1';
			vi.mocked(resolveAgentId).mockImplementation(() => {
				throw new Error('Agent not found');
			});
			vi.mocked(readSshRemotes).mockReturnValue([{ id: 'r1', name: 'laptop-box' } as never]);
		});
		afterEach(() => {
			vi.mocked(readSshRemotes).mockReturnValue([]);
		});

		/** The peer's host, answering on a bridge this test reads. */
		function peerHost() {
			const sendCommand = vi.fn().mockResolvedValue({ success: true, tabId: 'tab-9' });
			vi.mocked(resolvePeerAgent).mockResolvedValue({
				agent: { id: 'agent-1' },
				peer: 'laptop-box',
				withBridge: (action: (client: unknown) => Promise<unknown>) => action({ sendCommand }),
				release: vi.fn(async () => undefined),
			} as never);
			return sendCommand;
		}

		it.each([
			['the active tab', {}, 'send_command'],
			['a new tab', { newTab: true }, 'new_ai_tab_with_prompt'],
			['the queue', { queue: true }, 'enqueue_command'],
		])('dispatches to %s there, in the chain it spent from', async (_label, options, type) => {
			const sendCommand = peerHost();
			const result = await runDispatch('laptop-box:agent-1', 'Hello', options);
			expect(result).toMatchObject({ success: true, tabId: 'tab-9', peer: 'laptop-box' });
			expect(admitCliConsult).toHaveBeenCalledTimes(1);
			// Without the chain the other host would start a fresh budget, and two hosts could hand
			// work back and forth without end.
			expect(sendCommand.mock.calls[0][0]).toMatchObject({ type, consultChain: TARGET_CHAIN });
		});

		it('sends nothing once the budget is spent', async () => {
			vi.mocked(admitCliConsult).mockReturnValue({
				allowed: false,
				message: 'spent',
				code: CONSULT_BUDGET_EXHAUSTED_CODE,
			} as never);
			const result = await runDispatch('laptop-box:agent-1', 'Hello', { newTab: true });
			expect(result).toMatchObject({ success: false, code: CONSULT_BUDGET_EXHAUSTED_CODE });
			expect(resolvePeerAgent).not.toHaveBeenCalled();
		});

		it('still refuses a completion callback, which the peer cannot deliver', async () => {
			const result = await runDispatch('laptop-box:agent-1', 'Hello', {
				newTab: true,
				notifyOnComplete: 'me',
			});
			expect(result).toMatchObject({ success: false, code: 'INVALID_OPTIONS' });
			expect(resolvePeerAgent).not.toHaveBeenCalled();
		});

		it('reports a peer that is down as that, not as off the host', async () => {
			vi.mocked(resolvePeerAgent).mockRejectedValue(
				new PeerResolveError('host-down', 'No host is running.', ExitCode.NotRunning, 'laptop-box')
			);
			const result = await runDispatch('laptop-box:agent-1', 'Hello', {});
			expect(result).toMatchObject({ success: false, code: 'PEER_HOST_DOWN', peer: 'laptop-box' });
		});
	});

	describe('an agent on a linked computer', () => {
		/** The desktop here: it lists one live link and carries the call. */
		function desktop(outcome: Record<string, unknown> = { success: true, tabId: 'far-tab' }) {
			const sendCommand = vi.fn(async (message: Record<string, unknown>) =>
				message.action === 'agent-links'
					? { success: true, agentLinks: AGENT_LINKS }
					: message.action === 'agent-link-call'
						? { success: true, linkOutcome: outcome }
						: { success: false }
			);
			vi.mocked(withMaestroClient).mockImplementation(async (action) =>
				action({ sendCommand } as never)
			);
			return () => sendCommand.mock.calls.map(([m]) => m).filter((m) => m.call);
		}
		beforeEach(() => {
			vi.mocked(resolveAgentId).mockImplementation(() => {
				throw Object.assign(new Error('Agent not found'), { code: 'AGENT_NOT_FOUND' });
			});
		});

		it.each(['far-agent-1', 'Desk:Builder'])(
			"takes work from a hosted agent's turn by %s, in the chain it spent from",
			async (ref) => {
				process.env[HOSTED_TURN_ENV_VAR] = '1';
				process.env[CALLER_AGENT_ID_ENV_VAR] = 'me';
				vi.mocked(getSessionById).mockReturnValue({ id: 'me', name: 'Me' } as never);
				const calls = desktop();
				expect(await runDispatch(ref, 'Hello', { newTab: true })).toMatchObject({
					success: true,
					agentId: 'far-agent-1',
					tabId: 'far-tab',
					peer: 'Desk',
				});
				expect(calls()).toMatchObject([
					{
						call: {
							op: 'dispatch',
							agentId: 'far-agent-1',
							linkId: 'l1',
							text: 'Hello',
							consultChain: TARGET_CHAIN,
							fromAgentId: 'me',
							fromAgentName: 'Me',
						},
					},
				]);
				expect(admitCliConsult).toHaveBeenCalledTimes(1);
			}
		);

		it('refuses what cannot cross computers, and a spent budget, before sending anything', async () => {
			const calls = desktop();
			for (const options of [
				{ newTab: true, notifyOnComplete: 'me' },
				{ tab: 'tab-1' },
				{ queue: true },
			]) {
				expect(await runDispatch('far-agent-1', 'Hello', options)).toMatchObject({
					success: false,
					code: 'INVALID_OPTIONS',
				});
			}
			vi.mocked(admitCliConsult).mockReturnValue({
				allowed: false,
				message: 'spent',
				code: CONSULT_BUDGET_EXHAUSTED_CODE,
			} as never);
			expect(await runDispatch('far-agent-1', 'Hello', {})).toMatchObject({
				code: CONSULT_BUDGET_EXHAUSTED_CODE,
			});
			expect(calls()).toEqual([]);
		});

		it('leaves a name that several local agents share to the caller', async () => {
			const calls = desktop();
			vi.mocked(resolveAgentId).mockImplementation(() => {
				throw new Error("Ambiguous agent name 'far-agent-1'.");
			});
			expect(await runDispatch('far-agent-1', 'Hello', {})).toMatchObject({ success: false });
			expect(calls()).toEqual([]);
		});

		it('keeps the local refusal for an agent no link shares', async () => {
			desktop();
			expect(await runDispatch('nobody', 'Hello', {})).toMatchObject({ code: 'AGENT_NOT_FOUND' });
			process.env[HOSTED_TURN_ENV_VAR] = '1';
			expect(await runDispatch('nobody', 'Hello', {})).toMatchObject({ code: 'TARGET_OFF_HOST' });
		});
	});

	describe('--unless-auto-drive', () => {
		const autoDrive = { enabled: true, instructions: 'If it is cheap, go ahead.' };

		beforeEach(() => {
			vi.mocked(resolveAgentId).mockReturnValue('agent-abc-123');
		});

		it('sends nothing while Auto Drive answers for the agent', async () => {
			vi.mocked(getSessionById).mockReturnValueOnce({ id: 'agent-abc-123', autoDrive } as never);
			const result = await runDispatch('agent-abc', 'Yes', { tab: 'tab-1', unlessAutoDrive: true });
			expect(result).toMatchObject({ success: false, code: 'AUTO_DRIVE_ON' });
			expect(withMaestroClient).not.toHaveBeenCalled();
		});

		it.each([
			['the switch is off', { ...autoDrive, enabled: false }, true],
			['the flag is absent', autoDrive, undefined],
		])('sends when %s', async (_label, stored, unlessAutoDrive) => {
			vi.mocked(getSessionById).mockReturnValueOnce({
				id: 'agent-abc-123',
				autoDrive: stored,
			} as never);
			const sendCommand = vi.fn().mockResolvedValue({ success: true, tabId: 'tab-1' });
			vi.mocked(withMaestroClient).mockImplementation(async (action) =>
				action({ sendCommand } as never)
			);
			const result = await runDispatch('agent-abc', 'Yes', { tab: 'tab-1', unlessAutoDrive });
			expect(result.success).toBe(true);
			expect(sendCommand).toHaveBeenCalled();
		});

		it.each([
			['--queue', { queue: true }],
			['--held', { held: true }],
			['--shell', { shell: true }],
		])('rejects %s, which would outlive the check', async (_label, options) => {
			const result = await runDispatch('agent-abc', 'Yes', {
				tab: 'tab-1',
				unlessAutoDrive: true,
				...options,
			});
			expect(result).toMatchObject({ success: false, code: 'INVALID_OPTIONS' });
			expect(withMaestroClient).not.toHaveBeenCalled();
		});
	});

	describe('--if-last-message', () => {
		it('sends the guarded message type, which a desktop without the guard rejects', async () => {
			vi.mocked(resolveAgentId).mockReturnValue('agent-abc-123');
			const sendCommand = vi.fn().mockResolvedValue({
				success: false,
				error: 'Nothing was sent: the tab has moved on',
				code: 'LAST_MESSAGE_CHANGED',
			});
			vi.mocked(withMaestroClient).mockImplementation(async (action) =>
				action({ sendCommand } as never)
			);

			const result = await runDispatch('agent-abc', 'Yes', {
				tab: 'tab-1',
				ifLastMessage: 'log-9',
			});

			expect(sendCommand).toHaveBeenCalledWith(
				expect.objectContaining({
					type: 'send_command_if_last_message',
					tabId: 'tab-1',
					ifLastMessageId: 'log-9',
				}),
				'command_result'
			);
			expect(result).toMatchObject({ success: false, code: 'LAST_MESSAGE_CHANGED' });
		});

		it.each([
			['no --tab', {}],
			['an empty id', { tab: 'tab-1', ifLastMessage: ' ' }],
			['--new-tab', { newTab: true }],
			['--queue', { tab: 'tab-1', queue: true }],
			['--held', { tab: 'tab-1', held: true }],
			['--force', { tab: 'tab-1', force: true }],
			['--shell', { tab: 'tab-1', shell: true }],
		])('rejects %s before contacting the desktop', async (_label, options) => {
			const result = await runDispatch('agent-abc', 'Yes', {
				ifLastMessage: 'log-9',
				...options,
			});

			expect(result).toMatchObject({ success: false, code: 'INVALID_OPTIONS' });
			expect(withMaestroClient).not.toHaveBeenCalled();
		});
	});

	it('preserves an unknown new-tab receipt even without a tab ID', async () => {
		vi.mocked(resolveAgentId).mockReturnValue('agent-abc-123');
		const sendCommand = vi
			.fn()
			.mockResolvedValue({ success: false, unknown: true, dispatchId: 'uncertain' });
		mockMaestroClientWith(withMaestroClient, sendCommand);
		await dispatch('agent-abc', 'Hello', { newTab: true });
		expect(spies.getJsonOutput()).toMatchObject({
			success: false,
			unknown: true,
			dispatchId: 'uncertain',
			code: 'DISPATCH_UNKNOWN',
			tabId: null,
		});
	});

	it('dispatches to the exact tab when the new agent is missing from disk', async () => {
		vi.mocked(resolveAgentId)
			.mockImplementationOnce(() => {
				throw Object.assign(new Error('Agent not found: fresh'), { code: 'AGENT_NOT_FOUND' });
			})
			.mockReturnValueOnce('fresh-id');
		const sendCommand = vi
			.fn()
			.mockResolvedValueOnce({ success: true, agents: [{ id: 'fresh-id', name: 'fresh' }] })
			.mockResolvedValueOnce({ success: true, tabId: 'tab-1' });
		mockMaestroClientWith(withMaestroClient, sendCommand);
		await dispatch('fresh', 'Hello', { tab: 'tab-1' });
		expect(sendCommand).toHaveBeenLastCalledWith(
			expect.objectContaining({ type: 'send_command', sessionId: 'fresh-id', tabId: 'tab-1' }),
			'command_result'
		);
	});

	it.each([false, true])('preserves optional supervision receipts for queue=%s', async (queue) => {
		vi.mocked(resolveAgentId).mockReturnValue('agent-abc-123');
		const admission = {
			version: 1,
			dispatchId: 'dispatch',
			targetAgentId: 'agent-abc-123',
			targetTabId: 'tab',
			supervision: 'feature-off',
			outcome: queue ? 'queued' : 'accepted',
		};
		const sendCommand = vi.fn().mockResolvedValue({
			success: true,
			tabId: 'tab',
			dispatchId: 'dispatch',
			admission,
			queued: queue,
		});
		mockMaestroClientWith(withMaestroClient, sendCommand);
		await dispatch('agent-abc', 'Hello', { queue });
		expect(spies.getJsonOutput()).toMatchObject({
			success: true,
			dispatchId: 'dispatch',
			admission,
		});
	});

	it.each(['unknown', 'rejected'])(
		'preserves managed existing-tab %s receipts without resending',
		async (outcome) => {
			vi.mocked(resolveAgentId).mockReturnValue('agent-abc-123');
			const dispatchId = '715608e4-9e3c-4b50-b9ce-9ec48cb308ac';
			const admission = {
				version: 1,
				dispatchId,
				targetAgentId: 'agent-abc-123',
				targetTabId: 'tab',
				supervision: outcome === 'rejected' ? 'paused' : 'enrolled',
				outcome,
			};
			const sendCommand = vi.fn().mockResolvedValue({
				success: false,
				tabId: 'tab',
				dispatchId,
				admission,
				unknown: outcome === 'unknown',
				error: 'paused',
			});
			mockMaestroClientWith(withMaestroClient, sendCommand);
			await dispatch('agent-abc', 'work', { tab: 'tab', dispatchId });
			expect(spies.getJsonOutput()).toMatchObject({
				success: false,
				dispatchId,
				admission,
				code: outcome === 'unknown' ? 'DISPATCH_UNKNOWN' : 'DISPATCH_REFUSED',
			});
			expect(sendCommand).toHaveBeenCalledTimes(1);
			expect(sendCommand.mock.calls[0][0]).toMatchObject({
				type: 'send_command',
				dispatchId,
				tabId: 'tab',
			});
		}
	);

	describe('default (active tab) flow', () => {
		it('sends send_command in the background by default (no tabId) and surfaces the desktop-supplied tabId', async () => {
			vi.mocked(resolveAgentId).mockReturnValue('agent-abc-123');
			const mockSendCommand = vi
				.fn()
				.mockResolvedValue({ type: 'command_result', success: true, tabId: 'tab-active-99' });
			vi.mocked(withMaestroClient).mockImplementation(async (action) => {
				const mockClient = { sendCommand: mockSendCommand };
				return action(mockClient as never);
			});

			await dispatch('agent-abc', 'Hello world', {});

			expect(mockSendCommand).toHaveBeenCalledWith(
				{
					type: 'send_command',
					automated: true,
					dispatchId: expect.any(String),
					sessionId: 'agent-abc-123',
					command: 'Hello world',
					inputMode: 'ai',
					background: true,
					consultChain: TARGET_CHAIN,
				},
				'command_result'
			);

			const output = spies.getJsonOutput();
			expect(output).toEqual({
				success: true,
				agentId: 'agent-abc-123',
				sessionId: 'tab-active-99',
				tabId: 'tab-active-99',
			});
			expect(processExitSpy).not.toHaveBeenCalled();
		});

		it('reports a desktop refusal as a failure with its reason, not as success', async () => {
			// The desktop answers a refusal (target tab mid-turn, tab gone) as a
			// command_result with success: false. It used to be printed as
			// success: true, telling the caller a prompt was running when none was.
			vi.mocked(resolveAgentId).mockReturnValue('agent-abc-123');
			const mockSendCommand = vi.fn().mockResolvedValue({
				type: 'command_result',
				success: false,
				tabId: 'tab-busy',
				error: 'Maestro declined the dispatch: the target tab is mid-turn',
				code: 'DISPATCH_REFUSED',
			});
			vi.mocked(withMaestroClient).mockImplementation(async (action) => {
				const mockClient = { sendCommand: mockSendCommand };
				return action(mockClient as never);
			});

			await dispatch('agent-abc', 'Hello world', { tab: 'tab-busy' });

			const output = spies.getJsonOutput();
			expect(output.success).toBe(false);
			expect(output.code).toBe('DISPATCH_REFUSED');
			expect(output.error).toContain('mid-turn');
			expect(processExitSpy).toHaveBeenCalledWith(1);
		});

		it('passes through the desktop code on a refusal (e.g. SESSION_NOT_FOUND)', async () => {
			vi.mocked(resolveAgentId).mockReturnValue('agent-abc-123');
			vi.mocked(withMaestroClient).mockImplementation(async (action) => {
				const mockClient = {
					sendCommand: vi.fn().mockResolvedValue({
						type: 'command_result',
						success: false,
						error: 'Session not found: agent-abc-123',
						code: 'SESSION_NOT_FOUND',
					}),
				};
				return action(mockClient as never);
			});

			await dispatch('agent-abc', 'Hello world', {});

			const output = spies.getJsonOutput();
			expect(output).toMatchObject({ success: false, code: 'SESSION_NOT_FOUND' });
		});

		it('returns null tab/session IDs when the desktop omits tabId (no active tab)', async () => {
			vi.mocked(resolveAgentId).mockReturnValue('agent-abc-123');
			const mockSendCommand = vi.fn().mockResolvedValue({ type: 'command_result', success: true });
			vi.mocked(withMaestroClient).mockImplementation(async (action) => {
				const mockClient = { sendCommand: mockSendCommand };
				return action(mockClient as never);
			});

			await dispatch('agent-abc', 'Hello world', {});

			const output = spies.getJsonOutput();
			expect(output.tabId).toBeNull();
			expect(output.sessionId).toBeNull();
		});
	});

	it('reports a lost ordinary reply without giving replay instructions', async () => {
		vi.mocked(resolveAgentId).mockReturnValue('agent-abc-123');
		const dispatchId = '22222222-2222-4222-8222-222222222222';
		const sendCommand = vi.fn().mockRejectedValue(new Error('WebSocket request timed out'));
		mockMaestroClientWith(withMaestroClient, sendCommand);

		expect(await runDispatch('agent-abc', 'Hello', { tab: 'target', dispatchId })).toMatchObject({
			success: false,
			unknown: true,
			code: 'DISPATCH_UNKNOWN',
			tabId: 'target',
			dispatchId,
			error:
				'The host acknowledgment was lost. No durable admission was confirmed. Check the target tab before sending again.',
		});
		expect(sendCommand).toHaveBeenCalledOnce();
	});

	describe('--new-tab flow', () => {
		// Regression: an agent that armed a callback then polled for the result in
		// the same turn deadlocked on its own queued callback for six hours.
		it('tells the caller to end its turn once a callback is armed, and only then', async () => {
			vi.mocked(resolveAgentId).mockImplementation((id: string) => id);
			const sendCommand = vi
				.fn()
				.mockResolvedValueOnce({ success: true, tabId: 'new-tab', callbackId: 'cb_1' })
				.mockResolvedValueOnce({ success: true, tabId: 'new-tab' });
			vi.mocked(withMaestroClient).mockImplementation(async (action) =>
				action({ sendCommand } as never)
			);

			await dispatch('agent-abc', 'Hello', { newTab: true, notifyOnComplete: 'caller' });
			const armed = JSON.parse(consoleSpy.mock.calls[0][0]);
			expect(armed).toMatchObject({ callbackId: 'cb_1', note: DISPATCH_CALLBACK_TURN_RULE });
			expect(armed.note).toMatch(/end your turn/);

			await dispatch('agent-abc', 'Hello', { newTab: true });
			expect(JSON.parse(consoleSpy.mock.calls[1][0])).not.toHaveProperty('note');
		});

		it('preserves the dispatch ID on a transport timeout and never retries', async () => {
			vi.mocked(resolveAgentId).mockReturnValue('agent-abc-123');
			const sendCommand = vi.fn().mockRejectedValue(new Error('WebSocket request timed out'));
			mockMaestroClientWith(withMaestroClient, sendCommand);
			const result = await runDispatch('agent-abc', 'Hello', { newTab: true });
			expect(result).toMatchObject({
				success: false,
				unknown: true,
				code: 'DISPATCH_UNKNOWN',
				dispatchId: sendCommand.mock.calls[0][0].dispatchId,
			});
			expect(sendCommand).toHaveBeenCalledOnce();
		});

		it('returns an unknown receipt and the same dispatch ID without retrying', async () => {
			vi.mocked(resolveAgentId).mockReturnValue('agent-abc-123');
			const dispatchId = '22222222-2222-4222-8222-222222222222';
			const admission = {
				version: 1,
				dispatchId,
				outcome: 'unknown',
				targetTabId: 'held-tab',
				supervision: 'enrolled',
			};
			const sendCommand = vi.fn().mockResolvedValue({
				success: false,
				unknown: true,
				dispatchId,
				tabId: 'held-tab',
				admission,
			});
			mockMaestroClientWith(withMaestroClient, sendCommand);
			const result = await runDispatch('agent-abc', 'Hello', { newTab: true, dispatchId });
			expect(result).toMatchObject({
				success: false,
				unknown: true,
				dispatchId,
				admission,
				code: 'DISPATCH_UNKNOWN',
			});
			expect(sendCommand).toHaveBeenCalledOnce();
			expect(sendCommand.mock.calls[0][0].dispatchId).toBe(dispatchId);
		});

		it('sends new_ai_tab_with_prompt hidden and in the background by default and returns the freshly-created tabId', async () => {
			vi.mocked(resolveAgentId).mockReturnValue('agent-abc-123');
			const mockSendCommand = vi.fn().mockResolvedValue({
				type: 'new_ai_tab_with_prompt_result',
				success: true,
				tabId: 'tab-fresh-42',
			});
			vi.mocked(withMaestroClient).mockImplementation(async (action) => {
				const mockClient = { sendCommand: mockSendCommand };
				return action(mockClient as never);
			});

			await dispatch('agent-abc', 'Open a new conversation', { newTab: true });

			expect(mockSendCommand).toHaveBeenCalledWith(
				{
					type: 'new_ai_tab_with_prompt',
					automated: true,
					dispatchId: expect.any(String),
					sessionId: 'agent-abc-123',
					prompt: 'Open a new conversation',
					// The dispatched tab is created in the background; the tabId we
					// return is how the caller follows it without stealing the view.
					background: true,
					consultChain: TARGET_CHAIN,
					// ...and hidden, so a hand-off adds no chip to the target's strip.
					hidden: true,
				},
				'new_ai_tab_with_prompt_result'
			);

			const output = spies.getJsonOutput();
			expect(output.success).toBe(true);
			expect(output.tabId).toBe('tab-fresh-42');
			expect(output.sessionId).toBe('tab-fresh-42');
		});

		it('emits NEW_TAB_NO_ID when the desktop acks --new-tab without a tabId', async () => {
			// --new-tab's contract is to surface a fresh tab id for chaining.
			// If the desktop omits it (older build / race), we must fail loudly
			// with a dedicated code rather than returning `tabId: null` from a
			// "successful" response - downstream consumers (Maestro-Discord,
			// Cue) need to distinguish this from a generic command failure.
			vi.mocked(resolveAgentId).mockReturnValue('agent-abc-123');
			const mockSendCommand = vi
				.fn()
				.mockResolvedValue({ type: 'new_ai_tab_with_prompt_result', success: true });
			vi.mocked(withMaestroClient).mockImplementation(async (action) => {
				const mockClient = { sendCommand: mockSendCommand };
				return action(mockClient as never);
			});

			await dispatch('agent-abc', 'Open a new conversation', { newTab: true });

			const output = spies.getJsonOutput();
			expect(output.success).toBe(false);
			expect(output.code).toBe('NEW_TAB_NO_ID');
			expect(processExitSpy).toHaveBeenCalledWith(1);
		});

		it('reports the desktop reason when --new-tab is refused, not NEW_TAB_NO_ID (#1602)', async () => {
			// sendCommand resolves on any reply, success or not. A refusal carries
			// no tab id, so it used to fall through to the NEW_TAB_NO_ID branch and
			// be reported as "the desktop acked without a tab id" - a protocol
			// fault, which is the one thing it is not.
			vi.mocked(resolveAgentId).mockReturnValue('agent-abc-123');
			const mockSendCommand = vi.fn().mockResolvedValue({
				type: 'new_ai_tab_with_prompt_result',
				success: false,
				error: 'Agent not found: agent-abc-123',
			});
			vi.mocked(withMaestroClient).mockImplementation(async (action) => {
				const mockClient = { sendCommand: mockSendCommand };
				return action(mockClient as never);
			});

			await dispatch('agent-abc', 'Open a new conversation', { newTab: true });

			const output = spies.getJsonOutput();
			expect(output.success).toBe(false);
			expect(output.code).toBe('DISPATCH_REFUSED');
			expect(output.error).toBe('Agent not found: agent-abc-123');
			expect(processExitSpy).toHaveBeenCalledWith(1);
		});

		it('passes through queued: true from an older desktop that queued a --new-tab prompt', async () => {
			vi.mocked(resolveAgentId).mockReturnValue('agent-abc-123');
			const mockSendCommand = vi.fn().mockResolvedValue({
				type: 'new_ai_tab_with_prompt_result',
				success: true,
				tabId: 'tab-fresh-42',
				queued: true,
			});
			vi.mocked(withMaestroClient).mockImplementation(async (action) => {
				const mockClient = { sendCommand: mockSendCommand };
				return action(mockClient as never);
			});

			await dispatch('agent-abc', 'Open a new conversation', { newTab: true });

			const output = spies.getJsonOutput();
			expect(output.success).toBe(true);
			expect(output.tabId).toBe('tab-fresh-42');
			expect(output.queued).toBe(true);
		});

		it('rejects --new-tab combined with --force as INVALID_OPTIONS (no turn to bypass)', async () => {
			await dispatch('agent-abc', 'Hello', { newTab: true, force: true });

			const output = spies.getJsonOutput();
			expect(output.success).toBe(false);
			expect(output.code).toBe('INVALID_OPTIONS');
			expect(output.error).toContain('--new-tab cannot be combined with --force');
			expect(processExitSpy).toHaveBeenCalledWith(1);
			expect(withMaestroClient).not.toHaveBeenCalled();
		});
	});

	describe('--focus (foreground opt-in)', () => {
		it('omits background from send_command when --focus is passed', async () => {
			vi.mocked(resolveAgentId).mockReturnValue('agent-abc-123');
			const mockSendCommand = vi
				.fn()
				.mockResolvedValue({ type: 'command_result', success: true, tabId: 'tab-active-99' });
			vi.mocked(withMaestroClient).mockImplementation(async (action) => {
				const mockClient = { sendCommand: mockSendCommand };
				return action(mockClient as never);
			});

			// Commander sets `focus: true` when `--focus` is passed.
			await dispatch('agent-abc', 'Hello world', { focus: true });

			expect(mockSendCommand).toHaveBeenCalledWith(
				{
					type: 'send_command',
					automated: true,
					dispatchId: expect.any(String),
					sessionId: 'agent-abc-123',
					command: 'Hello world',
					inputMode: 'ai',
					consultChain: TARGET_CHAIN,
				},
				'command_result'
			);
		});

		it('omits background from new_ai_tab_with_prompt when --focus is combined with --new-tab', async () => {
			vi.mocked(resolveAgentId).mockReturnValue('agent-abc-123');
			const mockSendCommand = vi.fn().mockResolvedValue({
				type: 'new_ai_tab_with_prompt_result',
				success: true,
				tabId: 'tab-fresh-42',
			});
			vi.mocked(withMaestroClient).mockImplementation(async (action) => {
				const mockClient = { sendCommand: mockSendCommand };
				return action(mockClient as never);
			});

			await dispatch('agent-abc', 'Open a new conversation', { newTab: true, focus: true });

			expect(mockSendCommand).toHaveBeenCalledWith(
				{
					type: 'new_ai_tab_with_prompt',
					automated: true,
					dispatchId: expect.any(String),
					sessionId: 'agent-abc-123',
					prompt: 'Open a new conversation',
					consultChain: TARGET_CHAIN,
				},
				'new_ai_tab_with_prompt_result'
			);
		});

		it('gives the new tab a chip with --visible (still in the background)', async () => {
			vi.mocked(resolveAgentId).mockReturnValue('agent-abc-123');
			const mockSendCommand = vi.fn().mockResolvedValue({
				type: 'new_ai_tab_with_prompt_result',
				success: true,
				tabId: 'tab-fresh-42',
			});
			vi.mocked(withMaestroClient).mockImplementation(async (action) => {
				const mockClient = { sendCommand: mockSendCommand };
				return action(mockClient as never);
			});

			await dispatch('agent-abc', 'Open a new conversation', { newTab: true, visible: true });

			expect(mockSendCommand).toHaveBeenCalledWith(
				{
					type: 'new_ai_tab_with_prompt',
					automated: true,
					dispatchId: expect.any(String),
					sessionId: 'agent-abc-123',
					prompt: 'Open a new conversation',
					background: true,
					consultChain: TARGET_CHAIN,
				},
				'new_ai_tab_with_prompt_result'
			);
		});

		it('rejects --visible without --new-tab', async () => {
			const result = await runDispatch('agent-abc', 'Fix it', { visible: true });

			expect(result).toMatchObject({ success: false, code: 'INVALID_OPTIONS' });
			expect(withMaestroClient).not.toHaveBeenCalled();
		});

		it('forwards tabId but omits background when --tab is combined with --focus', async () => {
			vi.mocked(resolveAgentId).mockReturnValue('agent-abc-123');
			const mockSendCommand = vi
				.fn()
				.mockResolvedValue({ type: 'command_result', success: true, tabId: 'tab-xyz' });
			vi.mocked(withMaestroClient).mockImplementation(async (action) => {
				const mockClient = { sendCommand: mockSendCommand };
				return action(mockClient as never);
			});

			// The options.tab spread runs alongside the background omission; this
			// covers that distinct payload-building path (tabId present, no background).
			await dispatch('agent-abc', 'Follow up', { tab: 'tab-xyz', focus: true });

			expect(mockSendCommand).toHaveBeenCalledWith(
				{
					type: 'send_command',
					automated: true,
					dispatchId: expect.any(String),
					sessionId: 'agent-abc-123',
					command: 'Follow up',
					inputMode: 'ai',
					tabId: 'tab-xyz',
					consultChain: TARGET_CHAIN,
				},
				'command_result'
			);
		});

		it('lets --focus win when both flags are passed', async () => {
			// The pair is contradictory, and a script that sends both is better
			// served by the narrower ask than by a hard failure.
			vi.mocked(resolveAgentId).mockReturnValue('agent-abc-123');
			const mockSendCommand = vi
				.fn()
				.mockResolvedValue({ type: 'command_result', success: true, tabId: 'tab-active-99' });
			vi.mocked(withMaestroClient).mockImplementation(async (action) =>
				action({ sendCommand: mockSendCommand } as never)
			);

			await dispatch('agent-abc', 'Hi', { background: true, focus: true });

			expect(mockSendCommand.mock.calls[0][0]).not.toHaveProperty('background');
		});
	});

	describe('--tab <tabId> flow', () => {
		it('forwards the requested tabId in send_command so the desktop targets that tab', async () => {
			vi.mocked(resolveAgentId).mockReturnValue('agent-abc-123');
			const mockSendCommand = vi
				.fn()
				.mockResolvedValue({ type: 'command_result', success: true, tabId: 'tab-xyz' });
			vi.mocked(withMaestroClient).mockImplementation(async (action) => {
				const mockClient = { sendCommand: mockSendCommand };
				return action(mockClient as never);
			});

			await dispatch('agent-abc', 'Follow up', { tab: 'tab-xyz' });

			expect(mockSendCommand).toHaveBeenCalledWith(
				{
					type: 'send_command',
					automated: true,
					dispatchId: expect.any(String),
					sessionId: 'agent-abc-123',
					command: 'Follow up',
					inputMode: 'ai',
					background: false,
					tabId: 'tab-xyz',
					background: true,
					consultChain: TARGET_CHAIN,
				},
				'command_result'
			);

			const output = spies.getJsonOutput();
			expect(output.tabId).toBe('tab-xyz');
		});

		it('falls back to the caller-supplied tabId when the desktop response omits it', async () => {
			// An older desktop build (or a shape change) may not echo tabId
			// back. The CLI should still report the tabId the caller asked for
			// so chained dispatches keep working without relying on the desktop.
			vi.mocked(resolveAgentId).mockReturnValue('agent-abc-123');
			const mockSendCommand = vi.fn().mockResolvedValue({ type: 'command_result', success: true });
			vi.mocked(withMaestroClient).mockImplementation(async (action) => {
				const mockClient = { sendCommand: mockSendCommand };
				return action(mockClient as never);
			});

			await dispatch('agent-abc', 'Follow up', { tab: 'tab-xyz' });

			const output = spies.getJsonOutput();
			expect(output.tabId).toBe('tab-xyz');
		});

		it('rejects --tab combined with --new-tab as INVALID_OPTIONS', async () => {
			await dispatch('agent-abc', 'Hello', { newTab: true, tab: 'tab-xyz' });

			const output = spies.getJsonOutput();
			expect(output.success).toBe(false);
			expect(output.code).toBe('INVALID_OPTIONS');
			expect(output.error).toBe('--new-tab cannot be combined with --tab');
			expect(processExitSpy).toHaveBeenCalledWith(1);
			expect(withMaestroClient).not.toHaveBeenCalled();
		});
	});

	describe('a refused send_command', () => {
		const replyWith = (reply: Record<string, unknown>): void => {
			vi.mocked(resolveAgentId).mockReturnValue('agent-abc-123');
			vi.mocked(withMaestroClient).mockImplementation(async (action) =>
				action({ sendCommand: vi.fn().mockResolvedValue(reply) } as never)
			);
		};

		it('fails with the reply reason instead of reporting a dropped message as delivered', async () => {
			// What a headless host answers for a message it cannot take. The reply
			// resolves like any other, so only reading `success` tells them apart.
			replyWith({
				type: 'command_result',
				success: false,
				sessionId: 'agent-abc-123',
				error: 'A headless host cannot attach images to a turn. Nothing was sent.',
			});

			await dispatch('agent-abc', 'Hello', { tab: 'tab-xyz' });

			const output = spies.getJsonOutput();
			expect(output).toEqual({
				success: false,
				error: 'A headless host cannot attach images to a turn. Nothing was sent.',
				code: 'DISPATCH_REFUSED',
			});
			expect(processExitSpy).toHaveBeenCalledWith(1);
		});

		it('fails when the reply says success: false with no reason (the desktop renderer turned it away)', async () => {
			replyWith({ type: 'command_result', success: false, sessionId: 'agent-abc-123' });

			const result = await runDispatch('agent-abc', 'Hello', {});

			expect(result).toEqual({
				success: false,
				error: 'Maestro refused the message',
				code: 'DISPATCH_REFUSED',
			});
		});

		it('does not reclassify a refusal by the words in its reason', async () => {
			replyWith({ type: 'command_result', success: false, error: 'Session not found' });

			const result = await runDispatch('agent-abc', 'Hello', {});

			expect(result.code).toBe('DISPATCH_REFUSED');
			expect(result.error).toBe('Session not found');
		});

		it('says so when a headless host queued the message behind a running turn', async () => {
			replyWith({
				type: 'command_result',
				success: true,
				tabId: 'tab-xyz',
				queued: true,
				itemId: 'item-4',
				queuePosition: 1,
			});

			const result = await runDispatch('agent-abc', 'Hello', { tab: 'tab-xyz' });

			expect(result).toMatchObject({
				success: true,
				tabId: 'tab-xyz',
				queued: true,
				itemId: 'item-4',
				queuePosition: 1,
			});
		});
	});

	describe('--force flag', () => {
		it('includes force=true in the payload when allowConcurrentSend is enabled', async () => {
			vi.mocked(resolveAgentId).mockReturnValue('agent-abc-123');
			vi.mocked(readSettingValue).mockReturnValue(true);
			const mockSendCommand = vi
				.fn()
				.mockResolvedValue({ type: 'command_result', success: true, tabId: 'tab-active' });
			vi.mocked(withMaestroClient).mockImplementation(async (action) => {
				const mockClient = { sendCommand: mockSendCommand };
				return action(mockClient as never);
			});

			await dispatch('agent-abc', 'Concurrent message', { force: true });

			expect(readSettingValue).toHaveBeenCalledWith('allowConcurrentSend');
			expect(mockSendCommand).toHaveBeenCalledWith(
				{
					type: 'send_command',
					automated: true,
					dispatchId: expect.any(String),
					sessionId: 'agent-abc-123',
					command: 'Concurrent message',
					inputMode: 'ai',
					background: false,
					force: true,
					background: true,
					consultChain: TARGET_CHAIN,
				},
				'command_result'
			);
		});

		it('emits FORCE_NOT_ALLOWED when allowConcurrentSend is disabled', async () => {
			vi.mocked(resolveAgentId).mockReturnValue('agent-abc-123');
			vi.mocked(readSettingValue).mockReturnValue(false);

			await dispatch('agent-abc', 'Concurrent message', { force: true });

			const output = spies.getJsonOutput();
			expect(output.success).toBe(false);
			expect(output.code).toBe('FORCE_NOT_ALLOWED');
			expect(processExitSpy).toHaveBeenCalledWith(1);
			expect(withMaestroClient).not.toHaveBeenCalled();
		});
	});

	describe('--queue flow', () => {
		it('preserves a supplied queue reconciliation ID and unknown receipt with no resend', async () => {
			const dispatchId = '22222222-2222-4222-8222-222222222222';
			const mockSendCommand = vi.fn().mockResolvedValue({
				success: false,
				unknown: true,
				dispatchId,
				itemId: dispatchId,
				tabId: 'tab-1',
				admission: { outcome: 'unknown', dispatchId },
			});
			vi.mocked(resolveAgentId).mockReturnValue('agent-abc-123');
			vi.mocked(withMaestroClient).mockImplementation(async (action) =>
				action({ sendCommand: mockSendCommand } as never)
			);
			await dispatch('agent-abc', 'Second task', { queue: true, tab: 'tab-1', dispatchId });
			expect(mockSendCommand).toHaveBeenCalledOnce();
			expect(mockSendCommand).toHaveBeenCalledWith(
				expect.objectContaining({ type: 'enqueue_command', dispatchId }),
				'enqueue_command_result'
			);
			expect(spies.getJsonOutput()).toMatchObject({
				success: false,
				unknown: true,
				code: 'DISPATCH_UNKNOWN',
				dispatchId,
				itemId: dispatchId,
			});
		});
		it('returns the minted queue ID after transport acknowledgment loss', async () => {
			const mockSendCommand = vi.fn().mockRejectedValue(new Error('Command timed out'));
			vi.mocked(resolveAgentId).mockReturnValue('agent-abc-123');
			vi.mocked(withMaestroClient).mockImplementation(async (action) =>
				action({ sendCommand: mockSendCommand } as never)
			);
			await dispatch('agent-abc', 'Second task', { queue: true, tab: 'tab-1' });
			const input = mockSendCommand.mock.calls[0][0];
			expect(spies.getJsonOutput()).toMatchObject({
				unknown: true,
				code: 'DISPATCH_UNKNOWN',
				dispatchId: input.dispatchId,
			});
			expect(mockSendCommand).toHaveBeenCalledOnce();
		});

		it('sends enqueue_command with the target tab and surfaces queue position when busy', async () => {
			vi.mocked(resolveAgentId).mockReturnValue('agent-abc-123');
			const mockSendCommand = vi.fn().mockResolvedValue({
				type: 'enqueue_command_result',
				success: true,
				tabId: 'tab-1',
				queued: true,
				queuePosition: 2,
				queueLength: 2,
				itemId: 'item-9',
			});
			vi.mocked(withMaestroClient).mockImplementation(async (action) => {
				const mockClient = { sendCommand: mockSendCommand };
				return action(mockClient as never);
			});

			await dispatch('agent-abc', 'Second task', { queue: true, tab: 'tab-1' });

			expect(mockSendCommand).toHaveBeenCalledWith(
				{
					type: 'enqueue_command',
					automated: true,
					dispatchId: expect.any(String),
					sessionId: 'agent-abc-123',
					command: 'Second task',
					inputMode: 'ai',
					tabId: 'tab-1',
					background: true,
					consultChain: TARGET_CHAIN,
				},
				'enqueue_command_result'
			);

			const output = spies.getJsonOutput();
			expect(output).toEqual({
				success: true,
				agentId: 'agent-abc-123',
				sessionId: 'tab-1',
				tabId: 'tab-1',
				queued: true,
				queuePosition: 2,
				itemId: 'item-9',
			});
			expect(processExitSpy).not.toHaveBeenCalled();
		});

		it('reports queued=false (no position) when the idle target dispatched immediately', async () => {
			vi.mocked(resolveAgentId).mockReturnValue('agent-abc-123');
			const mockSendCommand = vi.fn().mockResolvedValue({
				type: 'enqueue_command_result',
				success: true,
				tabId: 'tab-1',
				queued: false,
			});
			vi.mocked(withMaestroClient).mockImplementation(async (action) =>
				action({ sendCommand: mockSendCommand } as never)
			);

			await dispatch('agent-abc', 'Run now', { queue: true, tab: 'tab-1' });

			const output = spies.getJsonOutput();
			expect(output.success).toBe(true);
			expect(output.queued).toBe(false);
			expect(output.queuePosition).toBeUndefined();
		});

		it('treats --wait as an alias for --queue', async () => {
			vi.mocked(resolveAgentId).mockReturnValue('agent-abc-123');
			const mockSendCommand = vi.fn().mockResolvedValue({
				type: 'enqueue_command_result',
				success: true,
				tabId: 'tab-1',
				queued: true,
				queuePosition: 1,
			});
			vi.mocked(withMaestroClient).mockImplementation(async (action) =>
				action({ sendCommand: mockSendCommand } as never)
			);

			await dispatch('agent-abc', 'x', { wait: true, tab: 'tab-1' });

			expect(mockSendCommand).toHaveBeenCalledWith(
				expect.objectContaining({ type: 'enqueue_command', tabId: 'tab-1' }),
				'enqueue_command_result'
			);
		});

		it('rejects --queue combined with --new-tab as INVALID_OPTIONS', async () => {
			await dispatch('agent-abc', 'Hello', { queue: true, newTab: true });

			const output = spies.getJsonOutput();
			expect(output.success).toBe(false);
			expect(output.code).toBe('INVALID_OPTIONS');
			expect(output.error).toContain('--queue cannot be combined with --new-tab');
			expect(processExitSpy).toHaveBeenCalledWith(1);
			expect(withMaestroClient).not.toHaveBeenCalled();
		});

		it('rejects --queue combined with --force as INVALID_OPTIONS', async () => {
			await dispatch('agent-abc', 'Hello', { queue: true, force: true });

			const output = spies.getJsonOutput();
			expect(output.success).toBe(false);
			expect(output.code).toBe('INVALID_OPTIONS');
			expect(output.error).toContain('--queue cannot be combined with --force');
			expect(processExitSpy).toHaveBeenCalledWith(1);
			expect(withMaestroClient).not.toHaveBeenCalled();
		});

		it('--held sends held:true, implies --queue, and reports held on a queued item', async () => {
			vi.mocked(resolveAgentId).mockReturnValue('agent-abc-123');
			const mockSendCommand = vi.fn().mockResolvedValue({
				type: 'enqueue_command_result',
				success: true,
				tabId: 'tab-1',
				queued: true,
				queuePosition: 1,
				itemId: 'item-held',
			});
			vi.mocked(withMaestroClient).mockImplementation(async (action) =>
				action({ sendCommand: mockSendCommand } as never)
			);

			await dispatch('agent-abc', 'Later', { held: true, tab: 'tab-1' });

			expect(mockSendCommand).toHaveBeenCalledWith(
				expect.objectContaining({ type: 'enqueue_command', tabId: 'tab-1', held: true }),
				'enqueue_command_result'
			);
			const output = spies.getJsonOutput();
			expect(output).toMatchObject({
				success: true,
				queued: true,
				held: true,
				itemId: 'item-held',
			});
		});

		it('rejects --held combined with --new-tab as INVALID_OPTIONS', async () => {
			await dispatch('agent-abc', 'Hello', { held: true, newTab: true });

			expect(spies.getJsonOutput().code).toBe('INVALID_OPTIONS');
			expect(withMaestroClient).not.toHaveBeenCalled();
		});

		it('maps a renderer tab-not-found reply to TAB_NOT_FOUND', async () => {
			vi.mocked(resolveAgentId).mockReturnValue('agent-abc-123');
			const mockSendCommand = vi.fn().mockResolvedValue({
				type: 'enqueue_command_result',
				success: false,
				error: 'Tab not found: ghost',
			});
			vi.mocked(withMaestroClient).mockImplementation(async (action) =>
				action({ sendCommand: mockSendCommand } as never)
			);

			await dispatch('agent-abc', 'x', { queue: true, tab: 'ghost' });

			const output = spies.getJsonOutput();
			expect(output.success).toBe(false);
			expect(output.code).toBe('TAB_NOT_FOUND');
			expect(processExitSpy).toHaveBeenCalledWith(1);
		});
	});

	describe('error mapping', () => {
		// The client classifies an absent app by TYPE, every cause gets the same
		// message, and the exit is 3. Downstream consumers (Maestro-Discord, Cue)
		// tell "app down" from "command rejected" by the code.
		it.each([
			['no-discovery-file'],
			['stale-discovery-file'],
			['connect-timeout'],
			['connect-failed'],
		] as const)(
			'maps a %s MaestroNotRunningError to MAESTRO_NOT_RUNNING, exit 3',
			async (reason) => {
				vi.mocked(resolveAgentId).mockReturnValue('agent-abc-123');
				vi.mocked(withMaestroClient).mockRejectedValue(new MaestroNotRunningError(reason));

				await dispatch('agent-abc', 'Hello', {});

				const output = spies.getJsonOutput();
				expect(output).toEqual({
					success: false,
					error: MAESTRO_NOT_RUNNING_MESSAGE,
					code: 'MAESTRO_NOT_RUNNING',
				});
				expect(processExitSpy).toHaveBeenCalledWith(3);
			}
		);

		// The old classifier matched English substrings, so a desktop-side
		// failure that happened to say "websocket" or "not running" was reported
		// as an absent app. Only the type counts now.
		it('does not reclassify an ordinary error by its wording', async () => {
			vi.mocked(resolveAgentId).mockReturnValue('agent-abc-123');
			vi.mocked(withMaestroClient).mockRejectedValue(
				new Error('Maestro desktop app is not running a websocket ECONNREFUSED')
			);

			await dispatch('agent-abc', 'Hello', {});

			const output = spies.getJsonOutput();
			expect(output.code).toBe('COMMAND_FAILED');
			expect(processExitSpy).toHaveBeenCalledWith(1);
		});

		it('maps unknown-session errors to SESSION_NOT_FOUND', async () => {
			vi.mocked(resolveAgentId).mockReturnValue('bad-session-id');
			vi.mocked(withMaestroClient).mockRejectedValue(new Error('Unknown session ID'));

			await dispatch('bad-session-id', 'Hello', {});

			const output = spies.getJsonOutput();
			expect(output.success).toBe(false);
			expect(output.code).toBe('SESSION_NOT_FOUND');
		});

		it('maps agent resolution failures to AGENT_NOT_FOUND', async () => {
			vi.mocked(resolveAgentId).mockImplementation(() => {
				throw new Error('No agent matching "bogus"');
			});

			await dispatch('bogus', 'Hello', {});

			const output = spies.getJsonOutput();
			expect(output.success).toBe(false);
			expect(output.code).toBe('AGENT_NOT_FOUND');
			expect(output.error).toBe('No agent matching "bogus"');
			expect(withMaestroClient).not.toHaveBeenCalled();
		});

		// Addressed by its local id with no desktop running, a hosted agent's dispatch goes to its
		// host over the peer route (`peer:agent`), never refused and never queued here.
		it("sends a hosted agent's dispatch to its host by the local id when no desktop runs", async () => {
			vi.mocked(readSettings).mockReturnValueOnce({ federationHostedAgents: true });
			vi.mocked(withMaestroClient).mockRejectedValueOnce(
				new MaestroNotRunningError('no-discovery-file')
			);
			vi.mocked(resolveAgentId).mockReturnValue('lifted-agent');
			vi.mocked(getSessionById).mockReturnValueOnce({
				id: 'lifted-agent',
				name: 'Lifted',
				toolType: 'claude-code',
				cwd: '/p',
				projectRoot: '/p',
				liftedTo: { peer: 'build-box', agentId: 'host-1', at: 1 },
			});
			vi.mocked(resolvePeerAgent).mockRejectedValueOnce(
				new PeerResolveError('host-down', 'No host on build-box.', ExitCode.NotRunning, 'build-box')
			);

			const result = await runDispatch('lifted-agent', 'Hello', {});

			expect(resolvePeerAgent).toHaveBeenCalledWith({ peer: 'build-box', agent: 'host-1' });
			expect(result.code).not.toBe('AGENT_LIFTED');
			expect(result).toMatchObject({ success: false, peer: 'build-box' });
		});
	});

	describe('runDispatch (programmatic API)', () => {
		// runDispatch is exported as a structured-result variant of the CLI
		// action so other code paths can invoke dispatch without spawning a
		// shell or relying on process.exit.
		it('returns a structured success result without exiting the process', async () => {
			vi.mocked(resolveAgentId).mockReturnValue('agent-abc-123');
			const mockSendCommand = vi
				.fn()
				.mockResolvedValue({ type: 'command_result', success: true, tabId: 'tab-active-1' });
			vi.mocked(withMaestroClient).mockImplementation(async (action) => {
				const mockClient = { sendCommand: mockSendCommand };
				return action(mockClient as never);
			});

			const result = await runDispatch('agent-abc', 'Hello', {});

			expect(result.success).toBe(true);
			expect(result.agentId).toBe('agent-abc-123');
			expect(result.tabId).toBe('tab-active-1');
			expect(result.sessionId).toBe('tab-active-1');
			expect(processExitSpy).not.toHaveBeenCalled();
		});

		it('returns a structured failure result on validation errors without exiting', async () => {
			const result = await runDispatch('agent-abc', 'Hello', {
				newTab: true,
				tab: 'tab-xyz',
			});

			expect(result.success).toBe(false);
			expect(result.code).toBe('INVALID_OPTIONS');
			expect(processExitSpy).not.toHaveBeenCalled();
		});
	});

	describe('caller attribution', () => {
		/** Wire a client that answers every command with `response`. */
		const stubClient = (response: Record<string, unknown>) => {
			const sendCommand = vi.fn().mockResolvedValue(response);
			mockMaestroClientWith(withMaestroClient, sendCommand);
			return sendCommand;
		};

		beforeEach(() => {
			vi.mocked(resolveAgentId).mockReturnValue('agent-abc-123');
		});

		it('names the calling agent and tab when run inside an agent shell', async () => {
			process.env[CALLER_AGENT_ID_ENV_VAR] = 'caller-agent';
			process.env[CALLER_TAB_ID_ENV_VAR] = 'caller-tab';
			const sendCommand = stubClient({ success: true });

			await runDispatch('agent-abc', 'Fix it', {});

			expect(sendCommand.mock.calls[0][0]).toMatchObject({
				type: 'send_command',
				dispatchId: expect.any(String),
				fromSessionId: 'caller-agent',
				fromTabId: 'caller-tab',
			});
		});

		it('names the caller on the --new-tab and --queue paths too', async () => {
			process.env[CALLER_AGENT_ID_ENV_VAR] = 'caller-agent';
			const sendCommand = stubClient({ success: true, tabId: 'tab-new' });

			await runDispatch('agent-abc', 'Fix it', { newTab: true });
			await runDispatch('agent-abc', 'Fix it', { queue: true });

			expect(sendCommand.mock.calls[0][0]).toMatchObject({
				type: 'new_ai_tab_with_prompt',
				dispatchId: expect.any(String),
				fromSessionId: 'caller-agent',
			});
			expect(sendCommand.mock.calls[0][0]).not.toHaveProperty('fromTabId');
			expect(sendCommand.mock.calls[1][0]).toMatchObject({
				type: 'enqueue_command',
				fromSessionId: 'caller-agent',
			});
		});

		it('adds nothing when no Maestro agent is calling', async () => {
			const sendCommand = stubClient({ success: true });

			await runDispatch('agent-abc', 'Fix it', {});

			expect(sendCommand.mock.calls[0][0]).not.toHaveProperty('fromSessionId');
			expect(sendCommand.mock.calls[0][0]).not.toHaveProperty('fromTabId');
		});
	});

	describe('the consult budget', () => {
		const refusal = {
			allowed: false as const,
			code: CONSULT_BUDGET_EXHAUSTED_CODE,
			message:
				'Consultation budget exhausted, so nothing was sent: the agents working on this message have spent 25 of 25 consults and delegations. The budget is the maxConsultationsPerTurn setting.',
		};

		/** Wire a client that answers every command with `response`. */
		const stubClient = (response: Record<string, unknown>) => {
			const sendCommand = vi.fn().mockResolvedValue(response);
			vi.mocked(withMaestroClient).mockImplementation(async (action) =>
				action({ sendCommand } as never)
			);
			return sendCommand;
		};

		beforeEach(() => {
			vi.mocked(resolveAgentId).mockReturnValue('agent-abc-123');
		});

		it('refuses with the JSON error shape and a non-zero exit, and reaches nobody', async () => {
			const sendCommand = stubClient({ success: true });
			vi.mocked(admitCliConsult).mockReturnValue(refusal);

			await dispatch('agent-abc', 'Take this over', {});

			expect(consoleSpy).toHaveBeenCalledOnce();
			expect(JSON.parse(consoleSpy.mock.calls[0][0])).toEqual({
				success: false,
				error: refusal.message,
				code: CONSULT_BUDGET_EXHAUSTED_CODE,
			});
			expect(processExitSpy).toHaveBeenCalledWith(1);
			// Refused before the desktop is reached at all.
			expect(withMaestroClient).not.toHaveBeenCalled();
			expect(sendCommand).not.toHaveBeenCalled();
		});

		it('names the budget, the number spent and the setting in the error', async () => {
			stubClient({ success: true });
			vi.mocked(admitCliConsult).mockReturnValue(refusal);

			const result = await runDispatch('agent-abc', 'Take this over', {});

			expect(result.success).toBe(false);
			expect(result.code).toBe(CONSULT_BUDGET_EXHAUSTED_CODE);
			expect(result.error).toContain('Consultation budget');
			expect(result.error).toContain('25 of 25');
			expect(result.error).toContain('maxConsultationsPerTurn');
		});

		it('refuses on the --new-tab and --queue paths too', async () => {
			const sendCommand = stubClient({ success: true, tabId: 'tab-new' });
			vi.mocked(admitCliConsult).mockReturnValue(refusal);

			const newTab = await runDispatch('agent-abc', 'Take this over', { newTab: true });
			const queued = await runDispatch('agent-abc', 'Take this over', { queue: true });

			expect(newTab).toEqual({ success: false, error: refusal.message, code: refusal.code });
			expect(queued).toEqual({ success: false, error: refusal.message, code: refusal.code });
			expect(sendCommand).not.toHaveBeenCalled();
		});

		it('spends once per dispatch, from the environment the command runs in', async () => {
			stubClient({ success: true });

			await runDispatch('agent-abc', 'Take this over', {});

			expect(admitCliConsult).toHaveBeenCalledExactlyOnceWith();
		});

		// Checked last: a dispatch that was never going to start must not cost the
		// chain one of its delegations.
		it('spends nothing on options it rejects', async () => {
			stubClient({ success: true });
			// `--force` is refused unless the setting allows it.
			vi.mocked(readSettingValue).mockReturnValue(false);

			await runDispatch('agent-abc', 'x', { newTab: true, tab: 'tab-1' });
			await runDispatch('agent-abc', 'x', { queue: true, force: true });
			await runDispatch('agent-abc', 'x', { force: true });
			await runDispatch('agent-abc', 'x', { notifyOnComplete: 'caller' });

			expect(admitCliConsult).not.toHaveBeenCalled();
		});

		it('spends nothing on an agent it cannot resolve', async () => {
			stubClient({ success: true });
			vi.mocked(resolveAgentId).mockImplementation(() => {
				throw new Error('Agent not found: nope');
			});

			const result = await runDispatch('nope', 'x', {});

			expect(result.code).toBe('AGENT_NOT_FOUND');
			expect(admitCliConsult).not.toHaveBeenCalled();
		});

		it("carries the target's place in the chain on all three message types", async () => {
			const sendCommand = stubClient({ success: true, tabId: 'tab-new' });

			await runDispatch('agent-abc', 'Take this over', {});
			await runDispatch('agent-abc', 'Take this over', { newTab: true });
			await runDispatch('agent-abc', 'Take this over', { queue: true });

			expect(sendCommand.mock.calls.map(([message]) => message.type)).toEqual([
				'send_command',
				'new_ai_tab_with_prompt',
				'enqueue_command',
			]);
			for (const [message] of sendCommand.mock.calls) {
				expect(message.consultChain).toEqual(TARGET_CHAIN);
			}
		});

		// Pianola's watch and orchestrate loops dispatch for hours under their own
		// rules; they are not a delegation made while working on one user message.
		it('skips the budget, and sends no chain, for a supervisor loop that opts out', async () => {
			const sendCommand = stubClient({ success: true });
			vi.mocked(admitCliConsult).mockReturnValue(refusal);

			const result = await runDispatch('agent-abc', 'Use tabs.', { skipConsultBudget: true });

			expect(result.success).toBe(true);
			expect(admitCliConsult).not.toHaveBeenCalled();
			expect(sendCommand.mock.calls[0][0]).not.toHaveProperty('consultChain');
		});
	});
	describe('--routing', () => {
		/** Wire a client that answers every command with `response`. */
		const stubClient = (response: Record<string, unknown>) => {
			const sendCommand = vi.fn().mockResolvedValue(response);
			mockMaestroClientWith(withMaestroClient, sendCommand);
			return sendCommand;
		};

		beforeEach(() => {
			vi.mocked(resolveAgentId).mockReturnValue('agent-abc-123');
			// The roster a mention resolves against: the target and one other agent.
			vi.mocked(readLiveSessions).mockReturnValue([
				{ id: 'agent-abc-123', name: 'Frontend', toolType: 'claude-code' },
				{ id: 'agent-backend', name: 'Backend', toolType: 'codex' },
			] as never);
			vi.mocked(readGroups).mockReturnValue([]);
		});

		it.each(['parallel', 'consult-first', 'handoff', 'only'])(
			'sends --routing %s as the mentionRouting the composer strip sets',
			async (mode) => {
				const sendCommand = stubClient({ success: true, tabId: 'tab-1' });

				const result = await runDispatch('agent-abc', 'look at this, @Backend', {
					routing: mode,
				});

				expect(result.success).toBe(true);
				expect(sendCommand.mock.calls[0][0]).toMatchObject({
					type: 'send_command',
					dispatchId: expect.any(String),
					mentionRouting: mode,
					consultChain: TARGET_CHAIN,
				});
			}
		);

		it('rejects an unknown mode before sending anything', async () => {
			const sendCommand = stubClient({ success: true });

			const result = await runDispatch('agent-abc', 'hi @Backend', { routing: 'sideways' });

			expect(result).toMatchObject({ success: false, code: 'INVALID_OPTIONS' });
			expect(result.error).toContain('--routing');
			expect(result.error).toContain('parallel, consult-first, handoff, only');
			expect(sendCommand).not.toHaveBeenCalled();
		});

		it('rejects --routing when the message mentions no other agent', async () => {
			const sendCommand = stubClient({ success: true });

			for (const message of ['no mention here', 'only myself, @Frontend', 'ask @Nobody']) {
				const result = await runDispatch('agent-abc', message, { routing: 'handoff' });
				expect(result).toMatchObject({ success: false, code: 'INVALID_OPTIONS' });
				expect(result.error).toContain('nothing to route');
			}
			expect(sendCommand).not.toHaveBeenCalled();
		});

		it('carries the routing on the --queue path', async () => {
			const sendCommand = stubClient({ success: true, queued: true, itemId: 'q1' });

			await runDispatch('agent-abc', 'then tell @Backend', { queue: true, routing: 'handoff' });

			expect(sendCommand.mock.calls[0][0]).toMatchObject({
				type: 'enqueue_command',
				mentionRouting: 'handoff',
				consultChain: TARGET_CHAIN,
			});
		});

		it('carries the routing on the --new-tab path', async () => {
			const sendCommand = stubClient({ success: true, tabId: 'tab-new' });

			await runDispatch('agent-abc', '@Backend look', { newTab: true, routing: 'only' });

			expect(sendCommand.mock.calls[0][0]).toMatchObject({
				type: 'new_ai_tab_with_prompt',
				dispatchId: expect.any(String),
				mentionRouting: 'only',
				consultChain: TARGET_CHAIN,
			});
		});

		// No person typed a dispatch, so the host keeps the agent's Nudge Message off it.
		it.each([
			['send_command', {}],
			['enqueue_command', { queue: true }],
			['new_ai_tab_with_prompt', { newTab: true }],
		])('marks the message as automated on %s', async (type, options) => {
			const sendCommand = stubClient({ success: true, tabId: 'tab-1', queued: true, itemId: 'q1' });

			await runDispatch('agent-abc', 'look', options);

			expect(sendCommand.mock.calls[0][0]).toMatchObject({ type, automated: true });
		});

		it('sends no mentionRouting without the flag, so the wording decides', async () => {
			const sendCommand = stubClient({ success: true });

			await runDispatch('agent-abc', 'look, @Backend', {});
			await runDispatch('agent-abc', 'look, @Backend', { queue: true });
			await runDispatch('agent-abc', 'look, @Backend', { newTab: true });

			for (const [message] of sendCommand.mock.calls) {
				expect(message).not.toHaveProperty('mentionRouting');
			}
			// Without the flag the roster is never read.
			expect(readLiveSessions).not.toHaveBeenCalled();
		});
	});
	// M17: a hosted agent of this desktop is dispatched to through the running desktop, as a local
	// and an SSH agent are, so its completion callback arms and its routing applies there.
	describe('a hosted agent of this desktop (M17)', () => {
		const sessionFor = (mode: AgentMode) => ({
			id: 'agent-abc-123',
			name: 'Frontend',
			toolType: 'claude-code',
			cwd: '/p',
			projectRoot: '/p',
			...agentModeFields(mode),
		});

		beforeEach(() => {
			vi.mocked(readSettings).mockReturnValue({ federationHostedAgents: true });
			vi.mocked(resolveAgentId).mockImplementation((ref: string) =>
				ref === 'caller' ? 'caller-agent' : 'agent-abc-123'
			);
			vi.mocked(readLiveSessions).mockReturnValue([
				{ id: 'agent-abc-123', name: 'Frontend', toolType: 'claude-code' },
				{ id: 'agent-backend', name: 'Backend', toolType: 'codex' },
			] as never);
			vi.mocked(readGroups).mockReturnValue([]);
		});

		afterEach(() => {
			vi.mocked(readSettings).mockReturnValue({});
			vi.mocked(getSessionById).mockImplementation(() => undefined);
			vi.mocked(readLiveSessions).mockReturnValue([]);
			vi.mocked(withMaestroClient).mockReset();
		});

		const flags = {
			newTab: true,
			notifyOnComplete: 'caller',
			callbackPrompt: 'Review it',
			routing: 'parallel',
		};

		it.each(AGENT_MODES)(
			'%s: --notify-on-complete and --routing reach the desktop, with the same fields and receipt',
			async (mode) => {
				vi.mocked(getSessionById).mockImplementation(() => sessionFor(mode) as never);
				const sendCommand = vi
					.fn()
					.mockResolvedValue({ success: true, tabId: 'tab-new', callbackId: 'cb-1' });
				mockMaestroClientWith(withMaestroClient, sendCommand);

				await dispatch('agent-abc', 'look at this, @Backend', { ...flags });

				const { dispatchId, ...sent } = sendCommand.mock.calls[0][0];
				expect(dispatchId).toEqual(expect.any(String));
				expect(sent).toEqual({
					type: 'new_ai_tab_with_prompt',
					automated: true,
					sessionId: 'agent-abc-123',
					prompt: 'look at this, @Backend',
					background: true,
					hidden: true,
					notifyOnComplete: 'caller-agent',
					callbackPrompt: 'Review it',
					mentionRouting: 'parallel',
					consultChain: TARGET_CHAIN,
				});
				const printed = spies.getJsonOutput();
				expect(printed).toEqual({
					success: true,
					agentId: 'agent-abc-123',
					sessionId: 'tab-new',
					tabId: 'tab-new',
					callbackId: 'cb-1',
					notifyOnComplete: 'caller-agent',
					note: DISPATCH_CALLBACK_TURN_RULE,
				});
				expect(resolvePeerAgent).not.toHaveBeenCalled();
				expect(processExitSpy).not.toHaveBeenCalled();
			}
		);

		it('hosted, no desktop running: refuses the callback and the routing, saying the desktop is needed', async () => {
			vi.mocked(getSessionById).mockImplementation(() => sessionFor('hosted') as never);
			vi.mocked(withMaestroClient).mockRejectedValue(
				new MaestroNotRunningError('no-discovery-file')
			);

			const callback = await runDispatch('agent-abc', 'look, @Backend', {
				newTab: true,
				notifyOnComplete: 'caller',
			});
			const routing = await runDispatch('agent-abc', 'look, @Backend', { routing: 'parallel' });

			for (const result of [callback, routing]) {
				expect(result).toMatchObject({ success: false, code: 'INVALID_OPTIONS', peer: 'box' });
				expect(result.error).toContain('needs the Maestro desktop running');
				expect(result.error).not.toContain('cannot reach across');
			}
			expect(resolvePeerAgent).not.toHaveBeenCalled();
		});
	});

	it('reports CALLER_RUN_UNAVAILABLE with stderr hint, non-zero exit, and no proof path when caller proof is gone', async () => {
		const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
		vi.stubEnv('MAESTRO_CALLER_RUN_PROOF_FILE', '/private/secret/proof-file');
		vi.mocked(withMaestroClient).mockRejectedValue(new CallerRunUnavailableError());

		try {
			await dispatch('agent-abc', 'hello', {});
			expect(processExitSpy).toHaveBeenCalledWith(1);
			const printed = spies.getJsonOutput();
			expect(printed).toEqual({
				success: false,
				error: 'CallerRunUnavailable',
				code: CALLER_RUN_UNAVAILABLE_CODE,
			});
			expect(errorSpy).toHaveBeenCalledWith(CALLER_RUN_UNAVAILABLE_HINT);
			const combinedOutput =
				JSON.stringify(printed) + errorSpy.mock.calls.map((c) => c.join(' ')).join('\n');
			expect(combinedOutput).not.toContain('/private/secret/proof-file');
		} finally {
			vi.unstubAllEnvs();
			errorSpy.mockRestore();
		}
	});

	it.each([
		['ordinary', {}],
		['new-tab', { newTab: true }],
		['queue', { queue: true }],
	])(
		'%s dispatch reports CALLER_RUN_UNAVAILABLE when the host closes with 1008 inside sendCommand',
		async (_label, flags) => {
			const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
			const sendCommand = vi
				.fn()
				.mockRejectedValue(new CallerRunUnavailableError({ closeCode: 1008 }));
			mockMaestroClientWith(withMaestroClient, sendCommand);

			try {
				await dispatch('agent-abc', 'hello', flags);
				expect(sendCommand).toHaveBeenCalledTimes(1);
				expect(processExitSpy).toHaveBeenCalledWith(1);
				expect(spies.getJsonOutput()).toEqual({
					success: false,
					error: 'CallerRunUnavailable',
					code: CALLER_RUN_UNAVAILABLE_CODE,
				});
				expect(errorSpy).toHaveBeenCalledWith(CALLER_RUN_UNAVAILABLE_HINT);
			} finally {
				errorSpy.mockRestore();
			}
		}
	);
});
