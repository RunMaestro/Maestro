import type { PermissionOption, RequestPermissionRequest } from '@agentclientprotocol/sdk';
import { describe, expect, it, vi } from 'vitest';
import {
	askAcpPermission,
	decideAcpPermission,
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
		request: { requestId: 'request-1' },
		completion: Promise.resolve({ outcome: 'selected', optionId: 'agent-chosen-id' }),
	}));
	return { open, withdraw: vi.fn(() => true) };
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

	it('asks nobody when the policy of the turn has the answer', async () => {
		const b = broker();
		const owner = { ...OWNER, policy: { mode: 'full', attended: true } as const };
		await expect(askAcpPermission(b, REQUEST, owner, 'open-session')).resolves.toEqual({
			outcome: { outcome: 'selected', optionId: 'agent-chosen-id' },
		});
		expect(b.open).not.toHaveBeenCalled();
	});

	it('takes the request back when the agent no longer waits for it', async () => {
		const { promise: completion, resolve } = Promise.withResolvers<{
			outcome: 'cancelled';
			reason: 'withdrawn';
		}>();
		const b: AcpPermissionBroker = {
			open: () => ({ request: { requestId: 'request-1' }, completion }),
			withdraw: vi.fn(() => {
				resolve({ outcome: 'cancelled', reason: 'withdrawn' });
				return true;
			}),
		};
		const owner = { ...OWNER, policy: { mode: 'standard', attended: true } as const };
		const gone = new AbortController();
		const answer = askAcpPermission(b, REQUEST, owner, 'open-session', gone.signal);
		expect(b.withdraw).not.toHaveBeenCalled();
		gone.abort();

		await expect(answer).resolves.toEqual(CANCELLED);
		expect(b.withdraw).toHaveBeenCalledExactlyOnceWith('request-1');
	});
});

describe('decideAcpPermission', () => {
	const option = (kind: PermissionOption['kind'], optionId: string = kind) => ({
		optionId,
		name: optionId,
		kind,
	});
	const ALL = [
		option('allow_always'),
		option('allow_once'),
		option('reject_once'),
		option('reject_always'),
	];
	const TWO_WAYS = [option('allow_once', 'plan-a'), option('allow_once', 'plan-b')];
	const NO_WAY = [option('reject_always', 'x'), option('reject_always', 'y')];

	it.each([
		['full', true, 'the whole choice', ALL, 'allow_once'],
		[
			'full',
			true,
			'no single use',
			[option('allow_always'), option('reject_once')],
			'allow_always',
		],
		['full', true, 'a choice between two', TWO_WAYS, 'ask'],
		['full', true, 'no way to allow', NO_WAY, 'ask'],
		['full', false, 'the whole choice', ALL, 'allow_once'],
		['full', false, 'a choice between two', TWO_WAYS, 'cancel'],
		['full', false, 'no way to allow', NO_WAY, 'cancel'],
		['standard', true, 'the whole choice', ALL, 'ask'],
		['standard', false, 'the whole choice', ALL, 'reject_once'],
		['standard', false, 'no plain no', NO_WAY, 'cancel'],
		['readonly', true, 'the whole choice', ALL, 'reject_once'],
		['readonly', true, 'a choice between two', TWO_WAYS, 'cancel'],
		['readonly', false, 'the whole choice', ALL, 'reject_once'],
	] as const)('%s (watched: %s), %s', (mode, attended, _offer, options, expected) => {
		const answer = decideAcpPermission(options, { mode, attended });
		if (expected === 'ask') expect(answer).toBeUndefined();
		else if (expected === 'cancel') expect(answer).toEqual(CANCELLED);
		else expect(answer).toEqual({ outcome: { outcome: 'selected', optionId: expected } });
	});
});
