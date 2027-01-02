/**
 * @file createSessionReply.test.ts
 * @description What a `create_session` caller hears when the new agent is not
 * confirmed. `maestro-cli create-agent` waits for a `create_session_result`
 * frame carrying its request id, so every outcome has to arrive as that frame,
 * with the reason: a create the desktop did not save, and one whose answer never
 * came (the callback rejects, naming the agent id to check before a retry).
 */

import { describe, it, expect, vi } from 'vitest';
import { handleCreateSession } from '../../../../main/web-server/handlers/messageHandlers/sessions';
import type {
	WebClient,
	WebClientMessage,
	MessageHandlerContext,
} from '../../../../main/web-server/handlers/messageHandlers/types';

function createWith(createSession: ReturnType<typeof vi.fn>) {
	const ctx = {
		send: vi.fn(),
		sendError: vi.fn(),
		callbacks: { createSession },
	} as unknown as MessageHandlerContext;
	const client = {} as WebClient;
	handleCreateSession(ctx, client, {
		name: 'Agent',
		toolType: 'codex',
		cwd: '/tmp',
		requestId: 'req-1',
	} as WebClientMessage);
	return { ctx, client };
}

describe('handleCreateSession - the reply the caller waits on', () => {
	it('reports a created agent with its id', async () => {
		const { ctx, client } = createWith(vi.fn().mockResolvedValue({ sessionId: 'new-1' }));

		await vi.waitFor(() => expect(ctx.send).toHaveBeenCalled());
		expect(ctx.send).toHaveBeenCalledWith(client, {
			type: 'create_session_result',
			success: true,
			sessionId: 'new-1',
			seededFromGroup: null,
			skipped: [],
			requestId: 'req-1',
		});
	});

	it('says an agent the desktop did not save was not saved', async () => {
		const { ctx, client } = createWith(vi.fn().mockResolvedValue(null));

		await vi.waitFor(() => expect(ctx.send).toHaveBeenCalled());
		expect(ctx.send).toHaveBeenCalledWith(client, {
			type: 'create_session_result',
			success: false,
			sessionId: undefined,
			seededFromGroup: null,
			skipped: [],
			error: 'Maestro did not confirm that the new agent was saved.',
			requestId: 'req-1',
		});
	});

	it('answers an unconfirmed create on the result frame, with its reason', async () => {
		const reason = 'Creation of agent abc-123 is unconfirmed. Check that ID before retrying.';
		const { ctx, client } = createWith(vi.fn().mockRejectedValue(new Error(reason)));

		await vi.waitFor(() => expect(ctx.send).toHaveBeenCalled());
		expect(ctx.send).toHaveBeenCalledWith(client, {
			type: 'create_session_result',
			success: false,
			error: reason,
			requestId: 'req-1',
		});
		expect(ctx.sendError).not.toHaveBeenCalled();
	});
});
