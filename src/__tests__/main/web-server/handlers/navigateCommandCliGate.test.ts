/**
 * Tests for the navigate_command entry of DOMAIN_COMMAND_HANDLERS: the actions
 * only the CLI socket may send are refused to a remote web client, and every
 * other action still forwards to the renderer.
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
import { NAVIGATE_COMMAND, NAVIGATE_COMMAND_RESULT } from '../../../../shared/interfaceNavigation';

const handleNavigate = DOMAIN_COMMAND_HANDLERS[NAVIGATE_COMMAND];
const webClient = { id: 'web-1' } as unknown as WebClient;
const cliClient = { id: 'cli-1', cli: true } as unknown as WebClient;
const send = vi.fn();
const navigateCommand = vi.fn();

function ctx(): MessageHandlerContext {
	return { send, callbacks: { navigateCommand } } as unknown as MessageHandlerContext;
}

const message = (fields: Record<string, unknown>) =>
	({ type: NAVIGATE_COMMAND, requestId: 'r1', ...fields }) as unknown as WebClientMessage;

describe('navigate_command over the web bridge', () => {
	beforeEach(() => vi.clearAllMocks());

	it.each([
		['commands', { action: 'commands' }],
		['command', { action: 'command', id: 'closeAllTabs' }],
		['browse', { action: 'browse', address: 'https://example.com' }],
		['file', { action: 'file', query: 'readme' }],
		['type', { action: 'type', text: 'hello', submit: true }],
		['press', { action: 'press', name: 'Delete', confirm: true }],
		['look', { action: 'look' }],
		['overview', { action: 'overview' }],
	])('refuses %s from a remote web client without reaching the renderer', async (_name, fields) => {
		handleNavigate(ctx(), webClient, message(fields));
		await vi.waitFor(() => expect(send).toHaveBeenCalled());
		expect(navigateCommand).not.toHaveBeenCalled();
		expect(send).toHaveBeenCalledWith(
			webClient,
			expect.objectContaining({
				type: NAVIGATE_COMMAND_RESULT,
				success: false,
				error: expect.stringContaining('only available to maestro-cli'),
				requestId: 'r1',
			})
		);
	});

	it('forwards a CLI-only action from the CLI socket', async () => {
		navigateCommand.mockResolvedValue({ success: true });
		handleNavigate(ctx(), cliClient, message({ action: 'command', id: 'gitDiff' }));
		await vi.waitFor(() => expect(navigateCommand).toHaveBeenCalled());
		expect(navigateCommand).toHaveBeenCalledWith({ action: 'command', id: 'gitDiff' });
	});

	it('forwards type from the CLI socket, already stripped of control characters', async () => {
		navigateCommand.mockResolvedValue({ success: true });
		handleNavigate(ctx(), cliClient, message({ action: 'type', text: 'hi\u001b there' }));
		await vi.waitFor(() => expect(navigateCommand).toHaveBeenCalled());
		expect(navigateCommand).toHaveBeenCalledWith({ action: 'type', text: 'hi there' });
	});

	it('still forwards an action a remote web client may send', async () => {
		navigateCommand.mockResolvedValue({ success: true });
		handleNavigate(ctx(), webClient, message({ action: 'where' }));
		await vi.waitFor(() => expect(navigateCommand).toHaveBeenCalled());
		expect(navigateCommand).toHaveBeenCalledWith({ action: 'where' });
	});
});
