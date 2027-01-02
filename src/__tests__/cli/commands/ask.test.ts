/**
 * @file ask.test.ts
 * @description Tests for the `maestro-cli ask` command.
 *
 * `ask` is the agent-to-agent QUESTION verb. It must never reach the dispatch
 * path: a dispatch lands in the target's active tab, which interrupts whatever
 * conversation the human has open there and sends the answer to the screen
 * instead of back to the agent that asked.
 */

import * as os from 'os';
import { describe, it, expect, vi } from 'vitest';
import { useCliProcessSpies } from '../helpers/cliCommandHarness';
import { buildRemoteAskerKey, CROSS_AGENT_ASK_TAB_ID } from '../../../shared/crossAgentTypes';
import type * as MaestroClientModule from '../../../cli/services/maestro-client';

vi.mock('../../../cli/services/maestro-client', async (importOriginal) => {
	const actual = await importOriginal<typeof MaestroClientModule>();
	return {
		...actual,
		withMaestroClient: vi.fn(),
	};
});

vi.mock('../../../cli/services/storage', () => ({
	resolveAgentId: vi.fn(),
	getSessionById: vi.fn(() => undefined),
	readSettings: vi.fn(() => ({})),
	readSshRemotes: vi.fn(() => []),
	resolveSshRemoteId: vi.fn((ref: string) => {
		throw new Error(`SSH remote not found: ${ref}`);
	}),
}));

// The consult budget is a file under the Maestro data directory. The real rule
// runs against a temp directory in services/consult-budget-guard.test.ts; here
// the guard is a mock, so no ask in this suite touches the live counter.
vi.mock('../../../cli/services/consult-budget-guard', () => ({
	admitCliConsult: vi.fn(),
}));
// Routes one test's target to a peer without dialing anything; null leaves routing alone.
const peerRoute = vi.hoisted(() => ({ value: null as { peer: string; agent: string } | null }));
// The peer host's bridge for one test: `withPeerAgent` hands its body this `sendCommand`.
const peerBridge = vi.hoisted(() => ({
	sendCommand: null as null | ((...args: unknown[]) => Promise<unknown>),
}));
vi.mock('../../../cli/services/peer-resolver', async (importOriginal) => {
	const actual = await importOriginal<typeof import('../../../cli/services/peer-resolver')>();
	return {
		...actual,
		routeAgentTarget: (...args: Parameters<typeof actual.routeAgentTarget>) =>
			peerRoute.value
				? { kind: 'peer' as const, target: peerRoute.value }
				: actual.routeAgentTarget(...args),
		withPeerAgent: (...args: Parameters<typeof actual.withPeerAgent>) => {
			const sendCommand = peerBridge.sendCommand;
			if (!sendCommand) return actual.withPeerAgent(...args);
			const [target, body] = args;
			return body({
				agent: { id: 'host-agent-1' },
				peer: target.peer,
				withBridge: (action: (client: unknown) => Promise<unknown>) => action({ sendCommand }),
			} as never);
		},
	};
});

import { ask } from '../../../cli/commands/ask';
import { withMaestroClient } from '../../../cli/services/maestro-client';
import {
	getSessionById,
	readSettings,
	readSshRemotes,
	resolveAgentId,
} from '../../../cli/services/storage';
import { admitCliConsult } from '../../../cli/services/consult-budget-guard';
import { CONSULT_BUDGET_EXHAUSTED_CODE } from '../../../shared/consultBudget';
import { isolateAgentEnv } from '../../helpers/agentEnvIsolation';
import { CALLER_AGENT_ID_ENV_VAR, CALLER_TAB_ID_ENV_VAR } from '../../../shared/agentDelegation';
import { HOSTED_TURN_ENV_VAR } from '../../../shared/maestro-lib/agents/lift-pointer';

/** Wire `withMaestroClient` to a stub client and hand back its sendCommand spy. */
function mockClient(response: Record<string, unknown>) {
	const sendCommand = vi.fn().mockResolvedValue(response);
	vi.mocked(withMaestroClient).mockImplementation(async (action) =>
		action({ sendCommand } as never)
	);
	return sendCommand;
}

/** A target not found here is looked up once among the linked agents. Nothing else may be sent. */
function expectOnlyLinksRead(sendCommand: ReturnType<typeof vi.fn>) {
	expect(sendCommand.mock.calls.map(([message]) => message)).toEqual([
		{ type: 'federation_command', action: 'agent-links' },
	]);
}

/** The place in the chain the guard hands the consulted agent by default. */
const TARGET_CHAIN = { chainId: 'chain-under-test', depth: 1 };

describe('ask command', () => {
	// `--from` defaults to the caller identity in the environment, and the suite
	// runs in whatever shell launched it - inside a Maestro agent that is a real id.
	isolateAgentEnv([CALLER_AGENT_ID_ENV_VAR, CALLER_TAB_ID_ENV_VAR, HOSTED_TURN_ENV_VAR]);

	const spies = useCliProcessSpies({ exitBehavior: 'noop' }, () => {
		vi.mocked(resolveAgentId).mockImplementation((id: string) => `resolved-${id}`);
		vi.mocked(admitCliConsult).mockReturnValue({ allowed: true, chain: TARGET_CHAIN });
	});

	it('sends cross_agent_ask - never send_command - and prints the answer', async () => {
		const sendCommand = mockClient({
			type: 'cross_agent_ask_result',
			success: true,
			answer: 'HMAC-signed cookie, no session table.',
			targetAgentName: 'PedTome',
		});

		await ask('pedtome', 'How does the gate work?', { from: 'kensho' });

		const [message] = sendCommand.mock.calls[0];
		expect(message.type).toBe('cross_agent_ask');
		expect(message).toMatchObject({
			sessionId: 'resolved-pedtome',
			question: 'How does the gate work?',
			fromSessionId: 'resolved-kensho',
			withContext: false,
		});
		expect(spies.consoleSpy).toHaveBeenCalledWith('HMAC-signed cookie, no session table.');
		expect(spies.processExitSpy).not.toHaveBeenCalled();
	});

	it('sends a fresh context by default and forwards the transcript only with --with-context', async () => {
		const sendCommand = mockClient({ success: true, answer: 'ok' });
		await ask('pedtome', 'q', { withContext: true });
		expect(sendCommand.mock.calls[0][0].withContext).toBe(true);
	});

	it('refuses a self-consult before touching the desktop', async () => {
		const sendCommand = mockClient({ success: true, answer: 'ok' });
		await ask('kensho', 'q', { from: 'kensho' });
		expect(sendCommand).not.toHaveBeenCalled();
		expect(spies.consoleErrorSpy).toHaveBeenCalledWith(
			expect.stringContaining('cannot consult itself')
		);
		expect(spies.processExitSpy).toHaveBeenCalledWith(1);
	});

	// Addressed by its local id, a hosted agent answers where it runs: the question goes to its
	// host over the `peer:agent` route, never refused and never asked of the local copy.
	it('asks a hosted agent on its host by the local id', async () => {
		vi.mocked(readSettings).mockReturnValueOnce({ federationHostedAgents: true });
		const localSend = mockClient({ type: 'cross_agent_ask_result', success: true });
		const peerSend = vi.fn().mockResolvedValue({
			type: 'cross_agent_ask_result',
			success: true,
			answer: 'in main',
		});
		vi.mocked(getSessionById).mockReturnValueOnce({
			id: 'resolved-builder',
			name: 'Builder',
			toolType: 'claude-code',
			cwd: '/p',
			projectRoot: '/p',
			liftedTo: { peer: 'build-box', agentId: 'host-1', at: 1 },
		});
		peerBridge.sendCommand = peerSend;
		try {
			await ask('builder', 'Where is the gate?', { json: true });
		} finally {
			peerBridge.sendCommand = null;
		}

		expect(localSend).not.toHaveBeenCalled();
		expect(peerSend.mock.calls[0][0]).toMatchObject({
			type: 'cross_agent_ask',
			sessionId: 'host-agent-1',
			question: 'Where is the gate?',
		});
		expect(spies.getJsonOutput()).toMatchObject({
			success: true,
			answer: 'in main',
			peer: 'build-box',
		});
		expect(spies.processExitSpy).not.toHaveBeenCalled();
	});

	// G2: from an agent's own shell, a hosted ask names its asker as a local ask does, so the host
	// keeps one consult tab per asking (machine, agent), named after it.
	it('names the calling agent to the host of a hosted agent, for its own consult tab', async () => {
		process.env[CALLER_AGENT_ID_ENV_VAR] = 'caller-agent';
		vi.mocked(readSettings).mockReturnValueOnce({ federationHostedAgents: true });
		const peerSend = vi.fn().mockResolvedValue({ type: 'cross_agent_ask_result', success: true });
		vi.mocked(getSessionById).mockImplementation(((id: string) =>
			id === 'caller-agent'
				? { id, name: 'Kensho', toolType: 'claude-code', cwd: '/k', projectRoot: '/k' }
				: {
						id: 'resolved-builder',
						name: 'Builder',
						toolType: 'claude-code',
						cwd: '/p',
						projectRoot: '/p',
						liftedTo: { peer: 'build-box', agentId: 'host-1', at: 1 },
					}) as never);
		peerBridge.sendCommand = peerSend;
		try {
			await ask('builder', 'Where is the gate?', {});
		} finally {
			peerBridge.sendCommand = null;
			vi.mocked(getSessionById).mockImplementation(() => undefined);
		}
		expect(peerSend.mock.calls[0][0]).toMatchObject({
			type: 'cross_agent_ask',
			askerKey: buildRemoteAskerKey({
				machine: os.hostname(),
				agentId: 'caller-agent',
				tabId: CROSS_AGENT_ASK_TAB_ID,
			}),
			fromAgentName: 'Kensho',
		});
		expect(peerSend.mock.calls[0][0]).not.toHaveProperty('fromSessionId');
	});

	it("refuses a target off the host from a hosted agent's turn, by name", async () => {
		const sendCommand = mockClient({ success: true, answer: 'ok' });
		process.env[HOSTED_TURN_ENV_VAR] = '1';
		vi.mocked(resolveAgentId).mockImplementationOnce(() => {
			throw new Error('Agent not found: laptop');
		});

		await ask('laptop', 'q', { json: true });

		const output = JSON.parse(spies.consoleSpy.mock.calls[0][0]);
		expect(output).toMatchObject({ success: false, code: 'TARGET_OFF_HOST' });
		expect(output.error).toContain('"laptop" is not an agent on this host');
		expect(sendCommand).not.toHaveBeenCalled();
	});

	it("asks an agent on a peer the host has from a hosted agent's turn, in the chain it spent from", async () => {
		process.env[HOSTED_TURN_ENV_VAR] = '1';
		vi.mocked(resolveAgentId).mockImplementation(() => {
			throw new Error('Agent not found');
		});
		vi.mocked(readSshRemotes).mockReturnValue([{ id: 'r1', name: 'laptop-box' } as never]);
		const peerSend = vi
			.fn()
			.mockResolvedValue({ type: 'cross_agent_ask_result', success: true, answer: 'in main' });
		peerBridge.sendCommand = peerSend;
		try {
			await ask('laptop-box:agent-1', 'Where is the gate?', { json: true });
		} finally {
			vi.mocked(readSshRemotes).mockReturnValue([]);
			peerBridge.sendCommand = null;
		}
		expect(spies.getJsonOutput()).toMatchObject({
			success: true,
			answer: 'in main',
			peer: 'laptop-box',
		});
		expect(admitCliConsult).toHaveBeenCalledTimes(1);
		// Without the chain the other host would start a fresh budget, and two hosts could ask each
		// other without end.
		expect(peerSend.mock.calls[0][0]).toMatchObject({ consultChain: TARGET_CHAIN });
	});

	it("refuses a peer the host does not have from a hosted agent's turn, before dialing anything", async () => {
		process.env[HOSTED_TURN_ENV_VAR] = '1';
		// No local agent by that name, so the target routes to a peer.
		vi.mocked(resolveAgentId).mockImplementation(() => {
			throw new Error('Agent not found');
		});
		await ask('laptop-box:agent-1', 'q', { json: true });
		const output = JSON.parse(spies.consoleSpy.mock.calls[0][0]);
		expect(output.code).toBe('TARGET_OFF_HOST');
		expect(admitCliConsult).not.toHaveBeenCalled();
	});

	// The Maestro system prompt tells every agent to pass `--from`: it names the asker on the host
	// as the caller's own identity does, instead of refusing the consult.
	it('names the --from agent to the host of a hosted agent', async () => {
		process.env[CALLER_AGENT_ID_ENV_VAR] = 'someone-else';
		vi.mocked(readSettings).mockReturnValueOnce({ federationHostedAgents: true });
		const peerSend = vi.fn().mockResolvedValue({
			type: 'cross_agent_ask_result',
			success: true,
			answer: 'ok',
		});
		vi.mocked(getSessionById).mockImplementation(((id: string) =>
			id === 'resolved-kensho'
				? { id, name: 'Kensho', toolType: 'claude-code', cwd: '/k', projectRoot: '/k' }
				: {
						id: 'resolved-builder',
						name: 'Builder',
						toolType: 'claude-code',
						cwd: '/p',
						projectRoot: '/p',
						liftedTo: { peer: 'build-box', agentId: 'host-1', at: 1 },
					}) as never);
		peerBridge.sendCommand = peerSend;
		try {
			await ask('builder', 'Where is the gate?', { from: 'kensho' });
		} finally {
			peerBridge.sendCommand = null;
			vi.mocked(getSessionById).mockImplementation(() => undefined);
		}
		expect(spies.processExitSpy).not.toHaveBeenCalled();
		expect(peerSend.mock.calls[0][0]).toMatchObject({
			type: 'cross_agent_ask',
			askerKey: buildRemoteAskerKey({
				machine: os.hostname(),
				agentId: 'resolved-kensho',
				tabId: CROSS_AGENT_ASK_TAB_ID,
			}),
			fromAgentName: 'Kensho',
		});
	});

	it('rejects an empty question', async () => {
		const sendCommand = mockClient({ success: true });
		await ask('pedtome', '   ', {});
		expect(sendCommand).not.toHaveBeenCalled();
		expect(spies.processExitSpy).toHaveBeenCalledWith(1);
	});

	it('waits longer than the desktop does so the desktop timeout is the one reported', async () => {
		// A client-side timeout can only say "the app did not answer", which sends
		// the caller debugging Maestro instead of the consult that went quiet.
		const sendCommand = mockClient({ success: true, answer: 'ok' });
		await ask('pedtome', 'q', { timeout: '60' });
		const [, responseType, clientTimeout] = sendCommand.mock.calls[0];
		expect(responseType).toBe('cross_agent_ask_result');
		expect(sendCommand.mock.calls[0][0].timeoutMs).toBe(60_000);
		expect(clientTimeout).toBeGreaterThan(60_000);
	});

	it('rejects a timeout outside the supported range', async () => {
		const sendCommand = mockClient({ success: true });
		await ask('pedtome', 'q', { timeout: '99999' });
		expect(sendCommand).not.toHaveBeenCalled();
		expect(spies.processExitSpy).toHaveBeenCalledWith(1);
	});

	it('keeps a partial answer on stdout while reporting the failure on stderr', async () => {
		mockClient({
			success: false,
			answer: 'Half an answer',
			error: 'the agent timed out',
			targetAgentName: 'PedTome',
		});

		await ask('pedtome', 'q', {});

		expect(spies.consoleSpy).toHaveBeenCalledWith('Half an answer');
		expect(spies.consoleErrorSpy).toHaveBeenCalledWith(
			expect.stringContaining('the agent timed out')
		);
		expect(spies.processExitSpy).toHaveBeenCalledWith(1);
	});

	it('names a stopped consult as stopped, not as a failure of the target', async () => {
		mockClient({ success: false, canceled: true, targetAgentName: 'PedTome' });
		await ask('pedtome', 'q', {});
		expect(spies.consoleErrorSpy).toHaveBeenCalledWith('Consult with PedTome was stopped');
	});

	it('emits a single JSON object with --json', async () => {
		mockClient({
			success: true,
			answer: 'Signed cookie.',
			targetAgentName: 'PedTome',
			targetTabId: 'consult-1',
		});

		await ask('pedtome', 'q', { json: true });

		expect(spies.getJsonOutput()).toEqual({
			success: true,
			answer: 'Signed cookie.',
			error: undefined,
			canceled: undefined,
			agentId: 'resolved-pedtome',
			agentName: 'PedTome',
			tabId: 'consult-1',
		});
	});

	describe('--btw side questions', () => {
		it('asks a side question of the named tab instead of consulting', async () => {
			const sendCommand = mockClient({
				type: 'cross_agent_ask_result',
				success: true,
				answer: 'teal',
			});

			await ask('pedtome', 'favourite colour?', { btw: true, tab: 'tab-7' });

			const [message] = sendCommand.mock.calls[0];
			expect(message).toMatchObject({
				type: 'cross_agent_ask',
				sessionId: 'resolved-pedtome',
				sideQuestion: true,
				targetTabId: 'tab-7',
			});
			expect(spies.consoleSpy).toHaveBeenCalledWith('teal');
		});

		it('lets an agent ask a side question about its own conversation', async () => {
			const sendCommand = mockClient({
				type: 'cross_agent_ask_result',
				success: true,
				answer: 'x',
			});

			await ask('kensho', 'what did I just do?', { btw: true, from: 'kensho' });

			expect(sendCommand).toHaveBeenCalledTimes(1);
			expect(spies.processExitSpy).not.toHaveBeenCalled();
		});

		it('refuses --tab without --btw and --with-context with it', async () => {
			const sendCommand = mockClient({});

			await ask('pedtome', 'q', { tab: 'tab-7' });
			await ask('pedtome', 'q', { btw: true, withContext: true });

			expect(sendCommand).not.toHaveBeenCalled();
			expect(spies.processExitSpy).toHaveBeenCalledTimes(2);
		});

		it('asks a peer agent the same side question, which its host forks its own tab for', async () => {
			const localSend = mockClient({});
			const peerSend = vi.fn().mockResolvedValue({
				type: 'cross_agent_ask_result',
				success: true,
				answer: 'teal',
			});
			peerRoute.value = { peer: 'build-box', agent: 'pedtome' };
			peerBridge.sendCommand = peerSend;
			try {
				await ask('build-box:pedtome', 'favourite colour?', { btw: true, tab: 'tab-7' });
			} finally {
				peerRoute.value = null;
				peerBridge.sendCommand = null;
			}

			expectOnlyLinksRead(localSend);
			expect(peerSend.mock.calls[0][0]).toMatchObject({
				type: 'cross_agent_ask',
				sessionId: 'host-agent-1',
				question: 'favourite colour?',
				sideQuestion: true,
				targetTabId: 'tab-7',
			});
			expect(spies.consoleSpy).toHaveBeenCalledWith('teal');
			expect(spies.processExitSpy).not.toHaveBeenCalled();
		});

		it('refuses --tab without --btw for a peer agent too', async () => {
			const peerSend = vi.fn();
			peerRoute.value = { peer: 'build-box', agent: 'pedtome' };
			peerBridge.sendCommand = peerSend;
			try {
				await ask('build-box:pedtome', 'q', { tab: 'tab-7' });
			} finally {
				peerRoute.value = null;
				peerBridge.sendCommand = null;
			}

			expect(peerSend).not.toHaveBeenCalled();
			expect(spies.consoleErrorSpy).toHaveBeenCalledWith('Error: --tab only applies to --btw');
			expect(spies.processExitSpy).toHaveBeenCalledTimes(1);
		});
	});

	describe('caller attribution', () => {
		it('defaults --from to the agent this shell runs under and forwards its tab', async () => {
			process.env[CALLER_AGENT_ID_ENV_VAR] = 'caller-agent';
			process.env[CALLER_TAB_ID_ENV_VAR] = 'caller-tab';
			const sendCommand = mockClient({ success: true, answer: 'yes' });

			await ask('pedtome', 'q', {});

			expect(sendCommand.mock.calls[0][0]).toMatchObject({
				fromSessionId: 'caller-agent',
				fromTabId: 'caller-tab',
			});
		});

		it("does not lend this shell's tab to an explicit --from naming another agent", async () => {
			process.env[CALLER_AGENT_ID_ENV_VAR] = 'caller-agent';
			process.env[CALLER_TAB_ID_ENV_VAR] = 'caller-tab';
			const sendCommand = mockClient({ success: true, answer: 'yes' });

			await ask('pedtome', 'q', { from: 'kensho' });

			expect(sendCommand.mock.calls[0][0]).toMatchObject({ fromSessionId: 'resolved-kensho' });
			expect(sendCommand.mock.calls[0][0]).not.toHaveProperty('fromTabId');
		});

		it('refuses an agent consulting itself through the default', async () => {
			process.env[CALLER_AGENT_ID_ENV_VAR] = 'resolved-pedtome';
			const sendCommand = mockClient({ success: true });

			await ask('pedtome', 'q', {});

			expect(sendCommand).not.toHaveBeenCalled();
			expect(spies.consoleErrorSpy).toHaveBeenCalledWith('Error: an agent cannot consult itself');
		});
	});

	it("asks an agent on a linked computer from a hosted agent's turn, through the desktop here", async () => {
		process.env[HOSTED_TURN_ENV_VAR] = '1';
		vi.mocked(resolveAgentId).mockImplementation(() => {
			throw Object.assign(new Error('Agent not found'), { code: 'AGENT_NOT_FOUND' });
		});
		const sendCommand = vi.fn(async (message: Record<string, unknown>) =>
			message.action === 'agent-links'
				? {
						success: true,
						// Paired both ways: the same computer and agent on two links.
						agentLinks: ['l0', 'l1'].map((id) => ({
							id,
							computer: 'Desk',
							status: 'on',
							agents: [{ id: 'far-agent-1', name: 'Builder', toolType: 'codex' }],
						})),
					}
				: { success: true, linkOutcome: { success: true, answer: 'Green.' } }
		);
		vi.mocked(withMaestroClient).mockImplementation(async (action) =>
			action({ sendCommand } as never)
		);
		await ask('far-agent-1', 'Is the build green?', { timeout: '60' });
		expect(spies.consoleSpy).toHaveBeenCalledWith('Green.');
		expect(sendCommand.mock.calls[1][0]).toMatchObject({
			action: 'agent-link-call',
			call: {
				op: 'ask',
				agentId: 'far-agent-1',
				text: 'Is the build green?',
				consultChain: TARGET_CHAIN,
				timeoutMs: 60_000,
			},
		});

		// The same agent as a hosted row of this computer. A paired station has no SSH remote, so its
		// link is the only way for a question to get there.
		vi.mocked(resolveAgentId).mockReturnValueOnce('row');
		vi.mocked(readSettings).mockReturnValueOnce({ federationHostedAgents: true });
		vi.mocked(getSessionById).mockReturnValueOnce({
			id: 'row',
			name: 'Builder',
			toolType: 'codex',
			liftedTo: { peer: 'Desk', agentId: 'far-agent-1', at: 1, hostRemoteId: 'l1' },
		} as never);
		await ask('row', 'Hosted here too?', {});
		expect(sendCommand.mock.calls[3][0]).toMatchObject({
			action: 'agent-link-call',
			call: { agentId: 'far-agent-1', linkId: 'l1', text: 'Hosted here too?' },
		});
		sendCommand.mockClear();

		// The other computer cannot read a transcript or a tab of this one.
		await ask('far-agent-1', 'And now?', { withContext: true });
		expect(spies.processExitSpy).toHaveBeenCalled();
		expectOnlyLinksRead(sendCommand);
	});

	describe('the consult budget', () => {
		const refusal = {
			allowed: false as const,
			code: CONSULT_BUDGET_EXHAUSTED_CODE,
			message:
				'Consultation budget exhausted, so nothing was sent: the agents working on this message have spent 25 of 25 consults and delegations. The budget is the maxConsultationsPerTurn setting.',
		};

		it('refuses loudly on stderr with a non-zero exit, and consults nobody', async () => {
			const sendCommand = mockClient({ success: true, answer: 'ok' });
			vi.mocked(admitCliConsult).mockReturnValue(refusal);

			await ask('pedtome', 'q', {});

			expect(spies.consoleErrorSpy).toHaveBeenCalledWith(`Error: ${refusal.message}`);
			expect(spies.processExitSpy).toHaveBeenCalledWith(1);
			// An empty answer would read as a peer with nothing to say.
			expect(spies.consoleSpy).not.toHaveBeenCalled();
			expect(withMaestroClient).not.toHaveBeenCalled();
			expect(sendCommand).not.toHaveBeenCalled();
		});

		it('reports the same message and code as every other verb with --json', async () => {
			mockClient({ success: true, answer: 'ok' });
			vi.mocked(admitCliConsult).mockReturnValue(refusal);

			await ask('pedtome', 'q', { json: true });

			expect(JSON.parse(spies.consoleSpy.mock.calls[0][0] as string)).toEqual({
				success: false,
				error: refusal.message,
				code: CONSULT_BUDGET_EXHAUSTED_CODE,
			});
			expect(spies.processExitSpy).toHaveBeenCalledWith(1);
		});

		it('spends once per ask, from the environment the command runs in', async () => {
			mockClient({ success: true, answer: 'ok' });

			await ask('pedtome', 'q', {});

			expect(admitCliConsult).toHaveBeenCalledExactlyOnceWith();
		});

		// Checked last: an ask that was never going to start must not cost the
		// chain one of its consults.
		it('spends nothing on an invocation it rejects', async () => {
			mockClient({ success: true });

			await ask('pedtome', '   ', {});
			await ask('kensho', 'q', { from: 'kensho' });
			await ask('pedtome', 'q', { timeout: '99999' });

			expect(admitCliConsult).not.toHaveBeenCalled();
		});

		it("sends the consulted agent's place in the chain with the question", async () => {
			const sendCommand = mockClient({ success: true, answer: 'ok' });

			await ask('pedtome', 'q', {});

			expect(sendCommand.mock.calls[0][0]).toMatchObject({
				type: 'cross_agent_ask',
				consultChain: TARGET_CHAIN,
			});
		});

		it('keeps a validation failure free of a code with --json', async () => {
			mockClient({ success: true });

			await ask('pedtome', '   ', { json: true });

			expect(JSON.parse(spies.consoleSpy.mock.calls[0][0] as string)).toEqual({
				success: false,
				error: 'question cannot be empty',
			});
		});
	});
});
