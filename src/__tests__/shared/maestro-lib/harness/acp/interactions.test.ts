import type { RequestPermissionRequest } from '@agentclientprotocol/sdk';
import { describe, expect, it, vi } from 'vitest';
import {
	askAcpPermission,
	type AcpPermissionBroker,
} from '../../../../../shared/maestro-lib/harness/acp/interactions';

const REQUEST: RequestPermissionRequest = {
	sessionId: 'open-session',
	toolCall: { toolCallId: 'call-1', title: 'Run tests?' },
	options: [{ optionId: 'agent-chosen-id', name: 'Allow once', kind: 'allow_once' }],
};
const OWNER = { sessionId: 'agent', tabId: 'tab', spawnGeneration: 3, provider: 'qwen3-coder' };
const CANCELLED = { outcome: { outcome: 'cancelled' } };

function broker() {
	const open = vi.fn<AcpPermissionBroker['open']>(() => ({
		completion: Promise.resolve({ outcome: 'selected', optionId: 'agent-chosen-id' }),
	}));
	return { open };
}

describe('askAcpPermission', () => {
	it('shows the request to its owner and returns the exact option id', async () => {
		const b = broker();
		await expect(askAcpPermission(b, REQUEST, OWNER, 'open-session')).resolves.toEqual({
			outcome: { outcome: 'selected', optionId: 'agent-chosen-id' },
		});
		expect(b.open).toHaveBeenCalledExactlyOnceWith(
			expect.objectContaining({ ...OWNER, toolCallId: 'call-1' })
		);
	});

	it('cancels a request from another session without asking', async () => {
		const b = broker();
		await expect(askAcpPermission(b, REQUEST, OWNER, 'other-session')).resolves.toEqual(CANCELLED);
		expect(b.open).not.toHaveBeenCalled();
	});

	it('cancels a request that has no owner without asking', async () => {
		const b = broker();
		await expect(askAcpPermission(b, REQUEST, undefined, 'open-session')).resolves.toEqual(
			CANCELLED
		);
		expect(b.open).not.toHaveBeenCalled();
	});
});
