/**
 * Device speech over the authenticated WebSocket: the socket a phone opens from
 * the web interface's QR code, over a tunnel or not.
 *
 * One message type, `device_speech`, whose `payload` is a `DeviceSpeechRequest`
 * and whose answers carry a `DeviceSpeechReply`. Everything about what may be
 * asked lives in `src/main/acappella/device-speech.ts`. This file is the
 * adapter: a way to write back, and a wait for room on the socket.
 *
 * No second credential. A socket here cleared the server token, and Web Login
 * when it is on, and can already prompt the owner's agents, which spends more
 * than a sentence of speech does.
 */

import { WebSocket } from 'ws';

import { getDeviceSpeech } from '../../../acappella/device-speech';
import {
	DEVICE_SPEECH_DISABLED_MESSAGE,
	DEVICE_SPEECH_MESSAGE,
	deviceSpeechRequestId,
	type DeviceSpeechReply,
} from '../../../../shared/acappella/device-speech';
import type { MessageHandlerContext, WebClient, WebClientMessage } from './types';

export { DEVICE_SPEECH_MESSAGE };

/** Unsent bytes past which the next second of audio waits. The socket is dropped at 8 MB. */
const MAX_UNSENT_BYTES = 1024 * 1024;
const WRITABLE_POLL_MS = 25;

/** Handle one `device_speech` frame. */
export function handleDeviceSpeech(
	ctx: MessageHandlerContext,
	client: WebClient,
	message: WebClientMessage
): void {
	const { payload } = message as { payload?: unknown };
	const send = (reply: DeviceSpeechReply) =>
		ctx.send(client, { type: DEVICE_SPEECH_MESSAGE, payload: reply });

	const service = getDeviceSpeech();
	if (!service) {
		send({
			op: 'error',
			id: deviceSpeechRequestId(payload),
			code: 'disabled',
			message: DEVICE_SPEECH_DISABLED_MESSAGE,
			recoverable: false,
		});
		return;
	}
	service.handle({ id: client.id, send, whenWritable: () => whenWritable(client) }, payload);
}

/** A socket went away. Ends what it was hearing and saying. */
export function handleDeviceSpeechDisconnect(clientId: string): void {
	getDeviceSpeech()?.disconnect(clientId);
}

async function whenWritable({ socket }: WebClient): Promise<boolean> {
	while (socket.readyState === WebSocket.OPEN) {
		if ((socket.bufferedAmount ?? 0) < MAX_UNSENT_BYTES) return true;
		// `ws` has no drain event for a text frame it queued itself.
		await new Promise((resolve) => setTimeout(resolve, WRITABLE_POLL_MS));
	}
	return false;
}
