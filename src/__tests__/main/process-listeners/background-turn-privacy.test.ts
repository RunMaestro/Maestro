/**
 * A background turn (`groomContext()`) may read what no browser is allowed to,
 * so its thinking and tool frames must not reach web clients. A chat turn's
 * still must, or this passes for the wrong reason.
 */

import { EventEmitter } from 'events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setupForwardingListeners } from '../../../main/process-listeners/forwarding-listeners';

const server = {
	hasNonBridgeClients: () => true,
	broadcastThinkingChunk: vi.fn(),
	broadcastToolEvent: vi.fn(),
};

let manager: EventEmitter;

beforeEach(() => {
	vi.useFakeTimers();
	vi.clearAllMocks();
	manager = new EventEmitter();
	setupForwardingListeners(
		manager as never,
		{
			safeSend: vi.fn(),
			getWebServer: () => server,
			patterns: {
				REGEX_AI_SUFFIX: /-ai-.+$/,
				REGEX_AI_TAB_ID: /-ai-(.+)$/,
				REGEX_BATCH_SESSION: /-batch-\d+$/,
				REGEX_SYNOPSIS_SESSION: /-synopsis-\d+$/,
			},
		} as never
	);
});
afterEach(() => {
	vi.useRealTimers();
});

function streamFrom(sessionId: string) {
	manager.emit('thinking-chunk', sessionId, 'what the digest said');
	manager.emit('tool-execution', sessionId, {
		toolName: 'Read',
		state: { status: 'completed', output: 'what the digest said' },
		timestamp: 1,
	});
	vi.advanceTimersByTime(1_000);
}

describe('web frames of a turn', () => {
	it('are never sent for a background turn', () => {
		streamFrom('groomer-1234');
		expect(server.broadcastThinkingChunk).not.toHaveBeenCalled();
		expect(server.broadcastToolEvent).not.toHaveBeenCalled();
	});

	it('are sent for a chat turn', () => {
		streamFrom('agent-1-ai-tab1');
		expect(server.broadcastThinkingChunk).toHaveBeenCalledTimes(1);
		expect(server.broadcastToolEvent).toHaveBeenCalledTimes(1);
	});
});
