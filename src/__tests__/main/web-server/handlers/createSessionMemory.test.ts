/**
 * @file createSessionMemory.test.ts
 * @description `maestro-cli create-agent --memory` sends `memoryAgent: true`.
 * The desktop prepares the memory first (prepareMemoryKit, the same step the Memory Agent
 * tile runs), creates the agent with the naming line already in its New Session Message,
 * binds the memory to the created id (finishMemoryKit), takes the line back out if that
 * fails, and reports the outcome as `memory` on the reply.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';

const prepareMemoryKit = vi.fn();
const finishMemoryKit = vi.fn();
const releaseMemoryKit = vi.fn();
vi.mock('../../../../main/memory-kit', () => ({
	prepareMemoryKit: (...args: unknown[]) => prepareMemoryKit(...args),
	finishMemoryKit: (...args: unknown[]) => finishMemoryKit(...args),
	releaseMemoryKit: (...args: unknown[]) => releaseMemoryKit(...args),
}));

const captureException = vi.fn();
vi.mock('../../../../main/utils/sentry', async (importOriginal) => ({
	...(await importOriginal<typeof import('../../../../main/utils/sentry')>()),
	captureException: (...args: unknown[]) => captureException(...args),
}));

import { handleCreateSession } from '../../../../main/web-server/handlers/messageHandlers/sessions';
import type {
	WebClient,
	WebClientMessage,
	MessageHandlerContext,
} from '../../../../main/web-server/handlers/messageHandlers/types';
import { MEMORY_AGENT_SSH_REFUSAL, memoryAgentSessionMessage } from '../../../../shared/memoryKit';

const NSM = memoryAgentSessionMessage('Agent');
let createSession: ReturnType<typeof vi.fn>;
let updateSessionConfig: ReturnType<typeof vi.fn>;
let send: ReturnType<typeof vi.fn>;

async function create(message: Partial<WebClientMessage>) {
	const ctx = {
		send,
		sendError: vi.fn(),
		callbacks: { createSession, updateSessionConfig },
	} as unknown as MessageHandlerContext;
	handleCreateSession(
		ctx,
		{} as WebClient,
		{
			name: 'Agent',
			toolType: 'claude-code',
			cwd: '/repo',
			requestId: 'r1',
			...message,
		} as WebClientMessage
	);
	await vi.waitFor(() => expect(send).toHaveBeenCalled());
	return send.mock.calls[0][1] as Record<string, unknown>;
}
const createdConfig = () =>
	createSession.mock.calls[0][4] as { newSessionMessage?: string } | undefined;

beforeEach(() => {
	createSession = vi.fn().mockResolvedValue({ sessionId: 'new-1' });
	updateSessionConfig = vi.fn().mockResolvedValue({ success: true });
	send = vi.fn();
	prepareMemoryKit
		.mockReset()
		.mockResolvedValue({ success: true, memoryName: 'Agent', output: '' });
	finishMemoryKit.mockReset().mockResolvedValue({ success: true, memoryName: 'Agent', output: '' });
	releaseMemoryKit
		.mockReset()
		.mockResolvedValue({ success: true, memoryName: 'Agent', output: '' });
});

describe('handleCreateSession - memoryAgent', () => {
	it('does not touch memory for an ordinary create', async () => {
		const reply = await create({ newSessionMessage: 'Be terse.' });
		expect(prepareMemoryKit).not.toHaveBeenCalled();
		expect(createdConfig()?.newSessionMessage).toBe('Be terse.');
		expect(reply.memory).toBeUndefined();
	});

	it('drops a copied naming line (duplicate-agent)', async () => {
		await create({ newSessionMessage: `${NSM}\n\nBe terse.` });
		expect(createdConfig()?.newSessionMessage).toBe('Be terse.');
	});

	it('prepares, creates with the naming line set, then finishes for the created id', async () => {
		const reply = await create({ memoryAgent: true, newSessionMessage: 'Be terse.' });
		expect(prepareMemoryKit).toHaveBeenCalledWith({
			cwd: '/repo',
			agentName: 'Agent',
			toolType: 'claude-code',
		});
		expect(createdConfig()?.newSessionMessage).toBe(`${NSM}\n\nBe terse.`);
		expect(finishMemoryKit).toHaveBeenCalledWith({
			cwd: '/repo',
			memoryName: 'Agent',
			agentId: 'new-1',
		});
		expect(updateSessionConfig).not.toHaveBeenCalled();
		expect(reply).toMatchObject({
			success: true,
			sessionId: 'new-1',
			memory: { success: true, memoryName: 'Agent' },
		});
	});

	it('still creates the agent when prepare fails, without a copied naming line, and reports why', async () => {
		prepareMemoryKit.mockResolvedValue({
			success: false,
			memoryName: 'Agent',
			output: '',
			error: 'nope',
		});
		const reply = await create({ memoryAgent: true, newSessionMessage: `${NSM}\n\nBe terse.` });
		expect(createdConfig()?.newSessionMessage).toBe('Be terse.');
		expect(finishMemoryKit).not.toHaveBeenCalled();
		expect(reply).toMatchObject({ success: true, memory: { success: false, error: 'nope' } });
	});

	it('takes the naming line back out when finish fails, and reports it', async () => {
		finishMemoryKit.mockResolvedValue({
			success: false,
			memoryName: 'Agent',
			output: '',
			error: 'boom',
		});
		const reply = await create({ memoryAgent: true, newSessionMessage: 'Be terse.' });
		expect(updateSessionConfig).toHaveBeenCalledWith('new-1', { stripMemoryNamingLine: true });
		expect(reply).toMatchObject({ success: true, memory: { success: false, error: 'boom' } });
	});

	it('still replies with the created id when taking the naming line out throws', async () => {
		finishMemoryKit.mockResolvedValue({
			success: false,
			memoryName: 'Agent',
			output: '',
			error: 'boom',
		});
		updateSessionConfig.mockRejectedValue(new Error('renderer gone'));
		const reply = await create({ memoryAgent: true, newSessionMessage: 'Be terse.' });
		expect(reply).toMatchObject({ success: true, sessionId: 'new-1' });
		expect(reply.memory).toMatchObject({ success: false });
		expect(String((reply.memory as { error?: string }).error)).toContain('renderer gone');
		expect(captureException).toHaveBeenCalledWith(
			expect.objectContaining({ message: 'renderer gone' }),
			expect.objectContaining({
				extra: expect.objectContaining({ operation: 'stripMemoryNamingLine', agentId: 'new-1' }),
			})
		);
	});

	it('refuses a Memory Agent on an SSH remote before anything is created', async () => {
		const reply = await create({
			memoryAgent: true,
			newSessionMessage: 'Be terse.',
			sessionSshRemoteConfig: { enabled: true, remoteId: 'r' },
		});
		expect(prepareMemoryKit).not.toHaveBeenCalled();
		expect(createSession).not.toHaveBeenCalled();
		expect(reply).toMatchObject({ success: false, error: MEMORY_AGENT_SSH_REFUSAL });
	});

	it('keeps the reserved name when creation is not confirmed (null is also a timeout)', async () => {
		createSession.mockResolvedValue(null);
		const reply = await create({ memoryAgent: true });
		expect(releaseMemoryKit).not.toHaveBeenCalled();
		expect(finishMemoryKit).not.toHaveBeenCalled();
		expect(reply.memory).toMatchObject({ success: false });
	});
});
