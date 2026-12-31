/**
 * @file deviceSpeech.test.ts
 *
 * The WebSocket adapter that carries speech for a paired app.
 *
 * Contracts defended:
 * - A frame that arrives with no service gets a STATED refusal that names its
 *   request. An app that gets no answer cannot tell "off" from "lost".
 * - Audio waits while the socket holds unsent bytes, and stops when it closes.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { WebSocket } from 'ws';

const service = vi.hoisted(() => ({ handle: vi.fn(), disconnect: vi.fn() }));
const registered = vi.hoisted(() => ({ current: null as unknown }));
vi.mock('../../../../main/acappella/device-speech', () => ({
	getDeviceSpeech: () => registered.current,
}));

import {
	DEVICE_SPEECH_MESSAGE,
	handleDeviceSpeech,
	handleDeviceSpeechDisconnect,
} from '../../../../main/web-server/handlers/messageHandlers/deviceSpeech';
import type { DeviceSpeechClient } from '../../../../main/acappella/device-speech';
import type {
	MessageHandlerContext,
	WebClient,
} from '../../../../main/web-server/handlers/messageHandlers/types';

const socket = { readyState: WebSocket.OPEN as number, bufferedAmount: 0 };
const client = { id: 'phone', connectedAt: 0, socket } as unknown as WebClient;
const send = vi.fn();
const ctx = { send } as unknown as MessageHandlerContext;
const payload = { op: 'speak', id: 's1', text: 'Hello.' };

beforeEach(() => {
	vi.useFakeTimers();
	vi.clearAllMocks();
	Object.assign(socket, { readyState: WebSocket.OPEN, bufferedAmount: 0 });
	registered.current = service;
});

afterEach(() => vi.useRealTimers());

describe('device_speech', () => {
	it('refuses by request id when there is no service', () => {
		registered.current = null;
		handleDeviceSpeech(ctx, client, { type: DEVICE_SPEECH_MESSAGE, payload });
		expect(send).toHaveBeenCalledWith(client, {
			type: DEVICE_SPEECH_MESSAGE,
			payload: expect.objectContaining({ op: 'error', id: 's1', code: 'disabled' }),
		});
		expect(() => handleDeviceSpeechDisconnect('phone')).not.toThrow();
	});

	it('hands the payload over with a way to answer on the same socket', () => {
		handleDeviceSpeech(ctx, client, { type: DEVICE_SPEECH_MESSAGE, payload });
		const [from, request] = service.handle.mock.calls[0] as [DeviceSpeechClient, unknown];
		expect(request).toBe(payload);
		expect(from.id).toBe('phone');
		from.send({ op: 'spoken', id: 's1', audioMs: 0 });
		expect(send).toHaveBeenCalledWith(client, {
			type: DEVICE_SPEECH_MESSAGE,
			payload: { op: 'spoken', id: 's1', audioMs: 0 },
		});
	});

	it('waits for room on the socket, and gives up when it closes', async () => {
		handleDeviceSpeech(ctx, client, { type: DEVICE_SPEECH_MESSAGE, payload });
		const [from] = service.handle.mock.calls[0] as [DeviceSpeechClient];
		await expect(from.whenWritable()).resolves.toBe(true);

		socket.bufferedAmount = 4 * 1024 * 1024;
		const settled = vi.fn();
		void from.whenWritable().then(settled);
		await vi.advanceTimersByTimeAsync(1000);
		expect(settled).not.toHaveBeenCalled();
		socket.bufferedAmount = 0;
		await vi.advanceTimersByTimeAsync(100);
		expect(settled).toHaveBeenCalledWith(true);

		socket.bufferedAmount = 4 * 1024 * 1024;
		const closed = from.whenWritable();
		socket.readyState = WebSocket.CLOSED;
		await vi.advanceTimersByTimeAsync(100);
		await expect(closed).resolves.toBe(false);
	});

	it('passes a disconnect on', () => {
		handleDeviceSpeechDisconnect('phone');
		expect(service.disconnect).toHaveBeenCalledWith('phone');
	});
});
