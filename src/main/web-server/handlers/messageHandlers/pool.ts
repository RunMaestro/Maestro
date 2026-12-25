/**
 * Maestro Pool WebSocket message handlers: another of the user's desktops asking
 * what this one offers, sending it a job, or calling a job off.
 *
 * ONLY a socket that presented this boot's secret is answered (`client.cli`).
 * Reading that secret takes a login on this machine, which is what makes the
 * caller the user's own. A paired device or a browser holds a narrower grant
 * that never covers this computer's GPU, so it is refused.
 *
 * The caller is another Maestro, never a person, so these have no CLI verb of
 * their own; `maestro-cli models pool` is the person's side.
 */

import {
	POOL_CANCEL_REQUEST,
	POOL_CANCEL_RESULT,
	POOL_GENERATE_REQUEST,
	POOL_GENERATE_RESULT,
	POOL_OFFER_REQUEST,
	POOL_OFFER_RESULT,
	type PoolJobReply,
} from '../../../../shared/local-models/pool';
import type { MessageHandlerFn } from './shared';

const NOT_ALLOWED: PoolJobReply = {
	ok: false,
	refusal: 'not-allowed',
	message: 'Only another Maestro signed in to this computer can use its models.',
};

/** Loaded on the first request, so a desktop nobody asks never loads the model stack for it. */
const loadPoolHost = () => import('../../../local-models/pool/pool-host');

const handlePoolOffer: MessageHandlerFn = async (ctx, client, message) => {
	const offer =
		client.cli === true
			? await (await loadPoolHost()).getPoolOffer()
			: { sharing: false, onBattery: false, busy: false, models: [] };
	ctx.send(client, { type: POOL_OFFER_RESULT, ...offer, requestId: message.requestId });
};

const handlePoolGenerate: MessageHandlerFn = async (ctx, client, message) => {
	const reply = (body: PoolJobReply) =>
		ctx.send(client, { type: POOL_GENERATE_RESULT, ...body, requestId: message.requestId });
	if (client.cli !== true) {
		reply(NOT_ALLOWED);
		return;
	}
	const gone = new AbortController();
	const onClose = () => gone.abort();
	client.socket.once('close', onClose);
	try {
		const { runPoolJob } = await loadPoolHost();
		const { job } = message as unknown as { job?: unknown };
		reply(await runPoolJob(client.id, job, gone.signal));
	} finally {
		client.socket.off('close', onClose);
	}
};

const handlePoolCancel: MessageHandlerFn = async (ctx, client, message) => {
	const { jobId } = message as unknown as { jobId?: unknown };
	const cancelled = client.cli === true && (await loadPoolHost()).cancelPoolJob(client.id, jobId);
	ctx.send(client, { type: POOL_CANCEL_RESULT, cancelled, requestId: message.requestId });
};

export const POOL_HANDLERS: Record<string, MessageHandlerFn> = {
	[POOL_OFFER_REQUEST]: handlePoolOffer,
	[POOL_GENERATE_REQUEST]: handlePoolGenerate,
	[POOL_CANCEL_REQUEST]: handlePoolCancel,
};
