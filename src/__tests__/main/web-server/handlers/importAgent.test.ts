/**
 * @file importAgent.test.ts
 * @description The desktop bridge answers `import_agent` (a Federation lift onto a remote that runs
 * Maestro itself). Before this handler the message was echoed and the lift stopped with "the
 * running Maestro app does not support the 'import_agent' command".
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

const importAgentIntoDesktop = vi.fn();
const buildDesktopAgentImportDeps = vi.fn((enqueue: unknown, processTable: unknown) => ({
	enqueue,
	processTable,
}));
vi.mock('../../../../main/federation/import-agent', () => ({
	importAgentIntoDesktop: (...args: unknown[]) => importAgentIntoDesktop(...args),
	buildDesktopAgentImportDeps: (enqueue: unknown, processTable: unknown) =>
		buildDesktopAgentImportDeps(enqueue, processTable),
}));

const answerAgentRunAsk = vi.fn(async () => ({ success: true }));
vi.mock('../../../../main/federation/host-agent-runs', () => ({
	answerAgentRunAsk: () => answerAgentRunAsk(),
}));

import { hostCallerRuns } from '../../../../main/agent-run/caller-identity';
import { handleCrossAgentAsk } from '../../../../main/web-server/handlers/messageHandlers/commands';
import { handleImportAgent } from '../../../../main/web-server/handlers/messageHandlers/sessions';
import type {
	MessageHandlerContext,
	WebClient,
	WebClientMessage,
} from '../../../../main/web-server/handlers/messageHandlers/types';
import type { DesktopAgentImportDeps } from '../../../../main/federation/import-agent';
import type { EnqueueCommandCallback } from '../../../../main/web-server/types';
import type { AgentImportQueuedMessage } from '../../../../shared/maestro-lib/client/types';

let send: ReturnType<typeof vi.fn>;
let enqueueCommand: ReturnType<typeof vi.fn>;

function run(
	message: Record<string, unknown>,
	callbacks: Record<string, unknown> = {},
	client: Partial<WebClient> = { federationPeer: true }
): void {
	handleImportAgent(
		{
			send,
			sendError: vi.fn(),
			callbacks: { enqueueCommand, ...callbacks },
		} as unknown as MessageHandlerContext,
		client as WebClient,
		{ type: 'import_agent', requestId: 'r1', ...message } as WebClientMessage
	);
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

const wire = {
	agent: { name: 'Substrate', toolType: 'claude-code', cwd: '/work/substrate' },
	tabs: [{ id: 'tA', agentSessionId: 'sess-A', logs: [] }],
	queue: [{ tabId: 'tA', text: 'go on' }],
};

beforeEach(() => {
	send = vi.fn();
	enqueueCommand = vi.fn().mockResolvedValue({ success: true });
	importAgentIntoDesktop.mockReset();
	buildDesktopAgentImportDeps.mockClear();
});

describe('handleImportAgent', () => {
	it('names the queued messages the desktop did not take', async () => {
		importAgentIntoDesktop.mockResolvedValue({
			ok: true,
			receipt: { agentId: 'agent-1', queued: 0, notices: ['not queued'], refusedQueue: [0] },
		});
		run(wire);
		await flush();
		expect(send).toHaveBeenCalledWith(
			expect.anything(),
			expect.objectContaining({ queued: 0, notices: ['not queued'], refusedQueue: [0] })
		);
	});

	it('reads the wire the way the headless host does and replies with the new agent', async () => {
		importAgentIntoDesktop.mockResolvedValue({
			ok: true,
			receipt: { agentId: 'agent-1', queued: 1 },
		});
		run(wire);
		await flush();
		expect(importAgentIntoDesktop.mock.calls[0][0]).toEqual({
			agent: { name: 'Substrate', provider: 'claude-code', cwd: '/work/substrate' },
			tabs: [{ id: 'tA', agentSessionId: 'sess-A', logs: [] }],
			queue: [{ tabId: 'tA', text: 'go on' }],
		});
		expect(send).toHaveBeenCalledWith(expect.anything(), {
			type: 'import_agent_result',
			success: true,
			sessionId: 'agent-1',
			queued: 1,
			requestId: 'r1',
		});
	});

	/** Run the wire's queue through the handler's own `enqueue`, as the real import does. */
	function importQueueForReal(): void {
		importAgentIntoDesktop.mockImplementation(
			async (
				input: { queue?: AgentImportQueuedMessage[] },
				deps: { enqueue: DesktopAgentImportDeps['enqueue'] }
			) => {
				for (const item of input.queue ?? []) {
					await deps.enqueue(
						'a',
						item.tabId,
						item.text,
						item.images,
						item.held === true,
						item.overrides,
						item.originHost
					);
				}
				return { ok: true, receipt: { agentId: 'a', queued: input.queue?.length ?? 0 } };
			}
		);
	}

	/** What the bridge's `enqueueCommand` received on its last call, by slot name. */
	function lastEnqueued() {
		const [
			sessionId,
			command,
			inputMode,
			tabId,
			images,
			background,
			held,
			consultChain,
			mentionRouting,
			dispatchCallback,
			control,
			turnOverrides,
			agentText,
			entryId,
			originHost,
			hostedTurn,
		] = enqueueCommand.mock.lastCall as Parameters<EnqueueCommandCallback>;
		return {
			sessionId,
			command,
			inputMode,
			tabId,
			images,
			background,
			held,
			consultChain,
			mentionRouting,
			dispatchCallback,
			control,
			turnOverrides,
			agentText,
			entryId,
			originHost,
			hostedTurn,
		};
	}

	it('queues through the bridge enqueue, in the background, on the named tab', async () => {
		importQueueForReal();
		run(wire);
		await flush();
		expect(lastEnqueued()).toEqual({
			sessionId: 'a',
			command: 'go on',
			inputMode: 'ai',
			tabId: 'tA',
			background: true,
			held: false,
		});
	});

	// The settings once landed in the `control` slot and the sender's computer in `entryId`: the
	// renderer threw on `control.item.tabId`, and the message was lost on both computers.
	it.each([
		['its own settings', { overrides: { model: 'opus', readOnly: true } }],
		['a sender computer', { originHost: 'laptop.local' }],
		[
			'both, held',
			{ held: true, overrides: { model: 'opus', readOnly: true }, originHost: 'laptop.local' },
		],
	])('hands a queued message with %s to the bridge in the right slots', async (_name, extra) => {
		importQueueForReal();
		run({ ...wire, queue: [{ tabId: 'tA', text: 'later', ...extra }] });
		await flush();
		const { held, overrides, originHost } = extra as Partial<AgentImportQueuedMessage>;
		expect(enqueueCommand).toHaveBeenCalledTimes(1);
		expect(lastEnqueued()).toEqual({
			sessionId: 'a',
			command: 'later',
			inputMode: 'ai',
			tabId: 'tA',
			background: true,
			held: held === true,
			turnOverrides: overrides,
			originHost,
		});
	});

	// Parity R55: the host checks a queued message's settings as it checks any client's overrides.
	it('reads a queued message settings off the wire, checked', async () => {
		importAgentIntoDesktop.mockResolvedValue({ ok: true, receipt: { agentId: 'a', queued: 1 } });
		run({
			...wire,
			queue: [
				{ tabId: 'tA', text: 'go on', overrides: { model: ' opus ', readOnly: 'yes', effort: '' } },
			],
		});
		await flush();
		expect(importAgentIntoDesktop.mock.calls[0][0].queue).toEqual([
			{ tabId: 'tA', text: 'go on', overrides: { model: 'opus' } },
		]);
	});

	it('hands the import the live process table, never the stored busy state (T7)', async () => {
		importAgentIntoDesktop.mockResolvedValue({ ok: true, receipt: { agentId: 'a', queued: 0 } });
		const processManager = { get: vi.fn(), kill: vi.fn(), closeAgent: vi.fn() };
		const getSessions = vi.fn(() => []);
		run(wire, {
			getSessions,
			getDebugPackageDeps: () => ({ getProcessManager: () => processManager }),
		});
		await flush();
		expect(buildDesktopAgentImportDeps.mock.calls[0][1]).toBe(processManager);
		expect(getSessions).not.toHaveBeenCalled();
	});

	it('refuses a tab without an id before importing anything', async () => {
		run({ ...wire, tabs: [{ logs: [] }] });
		await flush();
		expect(importAgentIntoDesktop).not.toHaveBeenCalled();
		expect(send).toHaveBeenCalledWith(expect.anything(), {
			type: 'import_agent_result',
			success: false,
			error: 'Every imported tab needs an id.',
			requestId: 'r1',
		});
	});

	it('marks a missing group as not found, the way a client tells it from a failure', async () => {
		importAgentIntoDesktop.mockResolvedValue({
			ok: false,
			code: 'not-found',
			message: 'No group g9.',
		});
		run(wire);
		await flush();
		expect(send).toHaveBeenCalledWith(expect.anything(), {
			type: 'import_agent_result',
			success: false,
			error: 'Not found: No group g9.',
			requestId: 'r1',
		});
	});

	it('reports a thrown import as a failure instead of leaving the client to time out', async () => {
		importAgentIntoDesktop.mockRejectedValue(new Error('disk full'));
		run(wire);
		await flush();
		expect(send).toHaveBeenCalledWith(expect.anything(), {
			type: 'import_agent_result',
			success: false,
			error: 'Failed to import agent: disk full',
			requestId: 'r1',
		});
	});

	it('is refused for a browser and for a CLI an agent runs, and open to a person on the CLI', async () => {
		importAgentIntoDesktop.mockResolvedValue({ ok: true, receipt: { agentId: 'a', queued: 0 } });
		run(wire, {}, {});
		const agentCli = { cli: true };
		const isRunClient = vi
			.spyOn(hostCallerRuns, 'isRunClient')
			.mockImplementation((client) => client === agentCli);
		try {
			run(wire, {}, agentCli);
			await flush();
			expect(importAgentIntoDesktop).not.toHaveBeenCalled();
			expect(send.mock.calls.map(([, frame]) => frame)).toEqual([
				expect.objectContaining({ type: 'import_agent_result', success: false, requestId: 'r1' }),
				expect.objectContaining({ type: 'import_agent_result', success: false, requestId: 'r1' }),
			]);
			run(wire, {}, { cli: true });
			await flush();
			expect(importAgentIntoDesktop).toHaveBeenCalledTimes(1);
		} finally {
			isRunClient.mockRestore();
		}
	});
});

describe('cross_agent_ask with an agent run', () => {
	const ask = (client: Partial<WebClient>) =>
		handleCrossAgentAsk(
			{
				send,
				sendError: vi.fn(),
				reportHandlerError: vi.fn(),
				callbacks: { getSessions: () => [{ id: 'a' }], getSessionDetail: () => ({ id: 'a' }) },
			} as unknown as MessageHandlerContext,
			client as WebClient,
			{
				type: 'cross_agent_ask',
				requestId: 'r1',
				sessionId: 'a',
				question: 'go',
				agentRun: {},
			} as unknown as WebClientMessage
		);

	it('is open to a paired Maestro only', async () => {
		ask({});
		await flush();
		expect(answerAgentRunAsk).not.toHaveBeenCalled();
		expect(send.mock.calls[0][1]).toMatchObject({
			type: 'cross_agent_ask_result',
			success: false,
			requestId: 'r1',
		});
		ask({ federationPeer: true });
		await vi.waitFor(() => expect(answerAgentRunAsk).toHaveBeenCalledTimes(1), { interval: 5 });
	});
});
