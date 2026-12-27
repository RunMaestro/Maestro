/**
 * Tests for the chat_shell_command entry of DOMAIN_COMMAND_HANDLERS: validate, forward, and never log
 * the command text.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('../../../../main/utils/logger', () => ({
	logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

import { DOMAIN_COMMAND_HANDLERS } from '../../../../main/web-server/handlers/messageHandlers/domainCommands';
import type {
	MessageHandlerContext,
	WebClient,
	WebClientMessage,
} from '../../../../main/web-server/handlers/messageHandlers/types';
import { logger } from '../../../../main/utils/logger';

const handleChatShellCommand = DOMAIN_COMMAND_HANDLERS.chat_shell_command;
const client = { id: 'c1' } as unknown as WebClient;
const send = vi.fn();
const chatShellCommand = vi.fn();

function ctx(overrides: Record<string, unknown> = {}): MessageHandlerContext {
	return {
		send,
		callbacks: {
			getSessionDetail: (id: string) => (id === 'a1' ? { id } : null),
			chatShellCommand,
			...overrides,
		},
	} as unknown as MessageHandlerContext;
}

const message = (fields: Record<string, unknown>) =>
	({ type: 'chat_shell_command', requestId: 'r1', ...fields }) as unknown as WebClientMessage;

describe('handleChatShellCommand', () => {
	beforeEach(() => vi.clearAllMocks());

	it('forwards a run and replies with the request id', async () => {
		const run = { runId: 'x', tabId: 't1', command: 'ls', cwd: '/r', status: 'running' };
		chatShellCommand.mockResolvedValue({ success: true, run });
		handleChatShellCommand(
			ctx(),
			client,
			message({ action: 'run', sessionId: 'a1', command: 'ls' })
		);
		await vi.waitFor(() => expect(send).toHaveBeenCalled());
		expect(chatShellCommand).toHaveBeenCalledWith({
			action: 'run',
			sessionId: 'a1',
			command: 'ls',
		});
		expect(send).toHaveBeenCalledWith(client, {
			type: 'chat_shell_command_result',
			success: true,
			run,
			requestId: 'r1',
		});
	});

	it('does not log the command text, which can carry a secret', () => {
		chatShellCommand.mockResolvedValue({ success: false, error: 'x' });
		handleChatShellCommand(
			ctx(),
			client,
			message({ action: 'run', sessionId: 'a1', command: 'curl -H "Authorization: sk-secret"' })
		);
		expect(JSON.stringify(vi.mocked(logger.info).mock.calls)).not.toContain('sk-secret');
	});

	it('refuses an unknown agent and an invalid request without asking the renderer', () => {
		handleChatShellCommand(ctx(), client, message({ action: 'read', sessionId: 'nope' }));
		handleChatShellCommand(ctx(), client, message({ action: 'run', sessionId: 'a1' }));
		expect(chatShellCommand).not.toHaveBeenCalled();
		expect(send.mock.calls[0][1]).toMatchObject({ success: false, code: 'SESSION_NOT_FOUND' });
		expect(send.mock.calls[1][1]).toMatchObject({ success: false });
	});

	it('refuses a run whose id or variables cannot be read, instead of running it without them', () => {
		const run = { action: 'run', sessionId: 'a1', command: 'ls' };
		handleChatShellCommand(ctx(), client, message({ ...run, runId: 7 }));
		handleChatShellCommand(ctx(), client, message({ ...run, env: { A: 1 } }));
		expect(chatShellCommand).not.toHaveBeenCalled();
		expect(send.mock.calls.map((call) => call[1].success)).toEqual([false, false]);
	});

	it('reports a rejection instead of leaving the caller waiting', async () => {
		chatShellCommand.mockRejectedValue(new Error('boom'));
		handleChatShellCommand(ctx(), client, message({ action: 'stop', sessionId: 'a1' }));
		await vi.waitFor(() => expect(send).toHaveBeenCalled());
		expect(send.mock.calls[0][1]).toMatchObject({
			success: false,
			error: 'Shell stop failed: boom',
		});
	});
});
