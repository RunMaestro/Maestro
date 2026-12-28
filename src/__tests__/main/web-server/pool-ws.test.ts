/**
 * The Maestro Pool over the WebSocket: only a socket that presented this boot's
 * secret may use this computer's models. A paired device or a browser may not.
 */

import { EventEmitter } from 'events';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const host = vi.hoisted(() => ({
	getPoolOffer: vi.fn(),
	runPoolJob: vi.fn(),
	cancelPoolJob: vi.fn(),
}));

vi.mock('../../../main/local-models/pool/pool-host', () => host);

import { POOL_HANDLERS } from '../../../main/web-server/handlers/messageHandlers/pool';

const send = vi.fn();
const ctx = { send } as never;

function client(cli: boolean) {
	return { id: 'c1', cli, socket: new EventEmitter() };
}

function handle(
	from: ReturnType<typeof client>,
	message: { type: string; [key: string]: unknown }
) {
	return POOL_HANDLERS[message.type](ctx, from as never, { requestId: 'r', ...message } as never);
}

beforeEach(() => {
	send.mockReset();
	host.getPoolOffer.mockReset().mockResolvedValue({ sharing: true, models: [] });
	host.runPoolJob
		.mockReset()
		.mockResolvedValue({ ok: true, output: { kind: 'text-gen', text: 'hi' } });
	host.cancelPoolJob.mockReset().mockReturnValue(true);
});

describe('pool messages', () => {
	it('answers another Maestro signed in to this computer', async () => {
		const peer = client(true);
		await handle(peer, { type: 'pool_offer' });
		await handle(peer, { type: 'pool_run', job: { jobId: 'j1' } });
		await handle(peer, { type: 'pool_cancel', jobId: 'j1' });
		expect(send.mock.calls.map(([, reply]) => reply)).toEqual([
			{ type: 'pool_offer_result', sharing: true, models: [], requestId: 'r' },
			{
				type: 'pool_run_result',
				ok: true,
				output: { kind: 'text-gen', text: 'hi' },
				requestId: 'r',
			},
			{ type: 'pool_cancel_result', cancelled: true, requestId: 'r' },
		]);
		expect(peer.socket.listenerCount('close')).toBe(0);
	});

	it('tells any other client nothing and runs nothing for it', async () => {
		const device = client(false);
		await handle(device, { type: 'pool_offer' });
		await handle(device, { type: 'pool_run', job: { jobId: 'j1' } });
		await handle(device, { type: 'pool_cancel', jobId: 'j1' });
		expect(send.mock.calls.map(([, reply]) => reply)).toEqual([
			expect.objectContaining({ sharing: false, models: [] }),
			expect.objectContaining({ ok: false, refusal: 'not-allowed' }),
			expect.objectContaining({ cancelled: false }),
		]);
		for (const call of Object.values(host)) expect(call).not.toHaveBeenCalled();
	});

	it('stops the job when the caller disconnects', async () => {
		const peer = client(true);
		let gone: AbortSignal | undefined;
		host.runPoolJob.mockImplementation(async (_id, _job, signal: AbortSignal) => {
			gone = signal;
			peer.socket.emit('close');
			return { ok: false, refusal: 'cancelled', message: 'x' };
		});
		await handle(peer, { type: 'pool_run', job: {} });
		expect(gone?.aborted).toBe(true);
	});
});
