/**
 * Tests for the `declined_step_command` bridge handler behind
 * `maestro-cli tab refusals`: what reaches the renderer, and that every request
 * gets an answer.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
vi.mock('../../../../main/plugins/plugin-manager-singleton', () => ({
	getPluginManager: () => null,
	getActivePluginManager: () => null,
	isPluginsFeatureEnabled: () => false,
}));
import { WebSocketMessageHandler } from '../../../../main/web-server/handlers/messageHandlers';
import type { WebClient } from '../../../../main/web-server/handlers/messageHandlers';
import { createMockClient, lastResponse, flush } from './handlerTestUtils';

const REQUEST = {
	type: 'declined_step_command',
	requestId: 'req-1',
	action: 'ask',
	sessionId: 'agent-1',
	tabId: 'tab-1',
};

describe('declined_step_command handler', () => {
	let handler: WebSocketMessageHandler;
	let client: WebClient;
	let declinedStepCommand: ReturnType<typeof vi.fn>;

	beforeEach(() => {
		handler = new WebSocketMessageHandler();
		client = createMockClient();
		declinedStepCommand = vi.fn().mockResolvedValue({ success: true, steps: [] });
		handler.setCallbacks({
			declinedStepCommand,
			getSessionDetail: vi.fn((id: string) => (id === 'agent-1' ? { id } : undefined)),
		} as never);
	});

	it('forwards a checked request and answers with its id', async () => {
		handler.handleMessage(client, { ...REQUEST, stepId: 'step-1' });
		await flush();
		expect(declinedStepCommand).toHaveBeenCalledWith({
			action: 'ask',
			sessionId: 'agent-1',
			tabId: 'tab-1',
			stepId: 'step-1',
		});
		expect(lastResponse(client)).toMatchObject({
			type: 'declined_step_command_result',
			requestId: 'req-1',
			success: true,
			steps: [],
		});
	});

	it.each([
		['an unknown action', { action: 'send' }],
		['an unknown agent', { sessionId: 'ghost' }],
	])('refuses %s without reaching the renderer', (_name, change) => {
		handler.handleMessage(client, { ...REQUEST, ...change });
		expect(declinedStepCommand).not.toHaveBeenCalled();
		expect(lastResponse(client)).toMatchObject({ requestId: 'req-1', success: false });
	});

	it('answers when the renderer round trip rejects', async () => {
		declinedStepCommand.mockRejectedValue(new Error('window closed'));
		handler.handleMessage(client, REQUEST);
		await flush();
		expect(lastResponse(client)).toMatchObject({
			success: false,
			error: expect.stringContaining('window closed'),
		});
	});
});
