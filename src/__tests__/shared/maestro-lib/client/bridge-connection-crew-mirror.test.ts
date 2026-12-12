import { afterEach, describe, expect, it, vi } from 'vitest';
import { WebSocketServer } from 'ws';
import { BridgeConnection } from '../../../../shared/maestro-lib/client/bridge-connection';
import {
	CREW_FEDERATION_MAX_FRAME_BYTES,
	CREW_MIRROR_REQUEST_TYPE,
	CREW_MIRROR_RESULT_TYPE,
} from '../../../../shared/crew/types';

async function startRawWsServer(
	onClientMessage: (sendRaw: (payload: string | Buffer) => void, rawMsg: string) => void
): Promise<{ port: number; close: () => Promise<void> }> {
	const wss = new WebSocketServer({ host: '127.0.0.1', port: 0, maxPayload: 32 * 1024 * 1024 });
	await new Promise<void>((resolve) => wss.once('listening', resolve));
	const addr = wss.address();
	const port = typeof addr === 'object' && addr ? addr.port : 0;

	wss.on('connection', (socket) => {
		socket.on('message', (data) => {
			onClientMessage((payload) => socket.send(payload), data.toString());
		});
	});

	return {
		port,
		close: () =>
			new Promise<void>((resolve) => {
				for (const client of wss.clients) client.terminate();
				wss.close(() => resolve());
			}),
	};
}

describe('BridgeConnection Crew mirror pre-parse 256 KB ceiling (SEC-05)', () => {
	const cleanups: Array<() => Promise<void>> = [];

	afterEach(async () => {
		while (cleanups.length > 0) {
			const fn = cleanups.pop();
			if (fn) await fn();
		}
	});

	it('rejects >256 KB crew_mirror_result frames with >2 KB leading padding strictly BEFORE JSON.parse', async () => {
		const server = await startRawWsServer((sendRaw, rawMsg) => {
			const req = JSON.parse(rawMsg) as { type: string; requestId?: string };
			if (req.type === CREW_MIRROR_REQUEST_TYPE) {
				// Place >2 KB of leading keys/padding before "type":"crew_mirror_result"
				const leadingPad = ' '.repeat(2048);
				const filler = 'x'.repeat(CREW_FEDERATION_MAX_FRAME_BYTES + 4096);
				const oversizedFrame = `{"pad":"${leadingPad}","type":"${CREW_MIRROR_RESULT_TYPE}","requestId":"${req.requestId}","blob":"${filler}"}`;
				sendRaw(Buffer.from(oversizedFrame, 'utf8'));
			}
		});
		cleanups.push(server.close);

		const conn = new BridgeConnection({
			endpoint: { port: server.port, token: 'tok', cliSecret: 'sec' },
			timeoutMs: 2000,
		});
		await conn.connect();
		cleanups.push(async () => conn.disconnect());

		const parseSpy = vi.spyOn(JSON, 'parse');
		try {
			await expect(
				conn.sendCommand(
					{ type: CREW_MIRROR_REQUEST_TYPE, maxTasks: 8, includeRoster: false },
					CREW_MIRROR_RESULT_TYPE,
					2000
				)
			).rejects.toThrow(/pre-parse limit/i);

			// JSON.parse must NEVER have been called on the oversized Crew mirror frame
			for (const call of parseSpy.mock.calls) {
				const arg = String(call[0] ?? '');
				expect(arg.length).toBeLessThanOrEqual(CREW_FEDERATION_MAX_FRAME_BYTES);
			}
		} finally {
			parseSpy.mockRestore();
		}
	});

	it('rejects >256 KB frames pre-parse when mixed requests are pending and crew_mirror_result appears past byte 512', async () => {
		const server = await startRawWsServer((sendRaw, rawMsg) => {
			const req = JSON.parse(rawMsg) as { type: string; requestId?: string };
			if (req.type === CREW_MIRROR_REQUEST_TYPE) {
				const leadingKey = 'a'.repeat(3000);
				const filler = 'y'.repeat(CREW_FEDERATION_MAX_FRAME_BYTES + 2048);
				const frame = `{"leading":"${leadingKey}","type":"${CREW_MIRROR_RESULT_TYPE}","requestId":"${req.requestId}","data":"${filler}"}`;
				sendRaw(Buffer.from(frame, 'utf8'));
			}
		});
		cleanups.push(server.close);

		const conn = new BridgeConnection({
			endpoint: { port: server.port, token: 'tok', cliSecret: 'sec' },
			timeoutMs: 2000,
		});
		await conn.connect();
		cleanups.push(async () => conn.disconnect());

		// Also queue a non-Crew pending request so onlyPendingCrewMirror is false
		const otherPending = conn.sendCommand({ type: 'ping' }, 'pong', 2000).catch(() => null);

		const parseSpy = vi.spyOn(JSON, 'parse');
		try {
			await expect(
				conn.sendCommand(
					{ type: CREW_MIRROR_REQUEST_TYPE, maxTasks: 4, includeRoster: false },
					CREW_MIRROR_RESULT_TYPE,
					2000
				)
			).rejects.toThrow(/pre-parse limit/i);

			for (const call of parseSpy.mock.calls) {
				const arg = String(call[0] ?? '');
				expect(arg.length).toBeLessThanOrEqual(CREW_FEDERATION_MAX_FRAME_BYTES);
			}
		} finally {
			parseSpy.mockRestore();
			conn.disconnect();
			await otherPending;
		}
	});

	it('rejects >256 KB frames pre-parse when crew_mirror_result uses JSON \\uXXXX escapes during mixed requests', async () => {
		const server = await startRawWsServer((sendRaw, rawMsg) => {
			const req = JSON.parse(rawMsg) as { type: string; requestId?: string };
			if (req.type === CREW_MIRROR_REQUEST_TYPE) {
				const filler = 'z'.repeat(CREW_FEDERATION_MAX_FRAME_BYTES + 2048);
				const escapedType = 'crew_\\u006dirror_result';
				const frame = `{"type":"${escapedType}","requestId":"${req.requestId}","data":"${filler}"}`;
				sendRaw(Buffer.from(frame, 'utf8'));
			}
		});
		cleanups.push(server.close);

		const conn = new BridgeConnection({
			endpoint: { port: server.port, token: 'tok', cliSecret: 'sec' },
			timeoutMs: 2000,
		});
		await conn.connect();
		cleanups.push(async () => conn.disconnect());

		const otherPending = conn.sendCommand({ type: 'ping' }, 'pong', 2000).catch(() => null);

		const parseSpy = vi.spyOn(JSON, 'parse');
		try {
			await expect(
				conn.sendCommand(
					{ type: CREW_MIRROR_REQUEST_TYPE, maxTasks: 4, includeRoster: false },
					CREW_MIRROR_RESULT_TYPE,
					2000
				)
			).rejects.toThrow(/pre-parse limit/i);

			for (const call of parseSpy.mock.calls) {
				const arg = String(call[0] ?? '');
				expect(arg.length).toBeLessThanOrEqual(CREW_FEDERATION_MAX_FRAME_BYTES);
			}
		} finally {
			parseSpy.mockRestore();
			conn.disconnect();
			await otherPending;
		}
	});

	it('rejects >256 KB frames pre-parse when both top-level "type" key and value use \\uXXXX escapes', async () => {
		const server = await startRawWsServer((sendRaw, rawMsg) => {
			const req = JSON.parse(rawMsg) as { type: string; requestId?: string };
			if (req.type === CREW_MIRROR_REQUEST_TYPE) {
				const filler = 'w'.repeat(CREW_FEDERATION_MAX_FRAME_BYTES + 2048);
				const frame = `{"\\u0074ype":"crew_\\u006dirror_result","requestId":"${req.requestId}","data":"${filler}"}`;
				sendRaw(Buffer.from(frame, 'utf8'));
			}
		});
		cleanups.push(server.close);

		const conn = new BridgeConnection({
			endpoint: { port: server.port, token: 'tok', cliSecret: 'sec' },
			timeoutMs: 2000,
		});
		await conn.connect();
		cleanups.push(async () => conn.disconnect());

		const otherPending = conn.sendCommand({ type: 'ping' }, 'pong', 2000).catch(() => null);
		const parseSpy = vi.spyOn(JSON, 'parse');
		try {
			await expect(
				conn.sendCommand(
					{ type: CREW_MIRROR_REQUEST_TYPE, maxTasks: 4, includeRoster: false },
					CREW_MIRROR_RESULT_TYPE,
					2000
				)
			).rejects.toThrow(/pre-parse limit/i);

			for (const call of parseSpy.mock.calls) {
				const arg = String(call[0] ?? '');
				expect(arg.length).toBeLessThanOrEqual(CREW_FEDERATION_MAX_FRAME_BYTES);
			}
		} finally {
			parseSpy.mockRestore();
			conn.disconnect();
			await otherPending;
		}
	});

	it('does NOT drop >256 KB non-Crew replies whose body quotes crew_mirror_result (solo and mixed pending)', async () => {
		const bigBody = `${'log line mentioning "type":"crew_mirror_result" '.repeat(6000)}END`;
		expect(Buffer.byteLength(bigBody, 'utf8')).toBeGreaterThan(CREW_FEDERATION_MAX_FRAME_BYTES);

		const server = await startRawWsServer((sendRaw, rawMsg) => {
			const req = JSON.parse(rawMsg) as { type: string; requestId?: string };
			if (req.type === 'get_transcript') {
				sendRaw(
					JSON.stringify({
						type: 'transcript_result',
						requestId: req.requestId,
						nested: { type: CREW_MIRROR_RESULT_TYPE },
						body: bigBody,
					})
				);
			} else if (req.type === CREW_MIRROR_REQUEST_TYPE) {
				sendRaw(
					JSON.stringify({
						type: CREW_MIRROR_RESULT_TYPE,
						requestId: req.requestId,
						success: true,
						supported: true,
						snapshot: { tasks: [] },
					})
				);
			}
		});
		cleanups.push(server.close);

		const conn = new BridgeConnection({
			endpoint: { port: server.port, token: 'tok', cliSecret: 'sec' },
			timeoutMs: 2000,
		});
		await conn.connect();
		cleanups.push(async () => conn.disconnect());

		// 1. No Crew mirror request pending: >256 KB non-Crew reply quoting crew_mirror_result succeeds
		const soloReply = await conn.sendCommand<{ type: string; body: string }>(
			{ type: 'get_transcript' },
			'transcript_result',
			2000
		);
		expect(soloReply.type).toBe('transcript_result');
		expect(soloReply.body.endsWith('END')).toBe(true);

		// 2. Mixed pending (Crew mirror + non-Crew transcript): >256 KB non-Crew reply still succeeds
		const crewPromise = conn.sendCommand<{ type: string; success: boolean }>(
			{ type: CREW_MIRROR_REQUEST_TYPE, maxTasks: 4, includeRoster: false },
			CREW_MIRROR_RESULT_TYPE,
			2000
		);
		const transcriptPromise = conn.sendCommand<{ type: string; body: string }>(
			{ type: 'get_transcript' },
			'transcript_result',
			2000
		);
		const [crewReply, mixedReply] = await Promise.all([crewPromise, transcriptPromise]);
		expect(crewReply.success).toBe(true);
		expect(mixedReply.type).toBe('transcript_result');
		expect(mixedReply.body.endsWith('END')).toBe(true);
	});

	it('passes >256 KB queue_changed broadcast frames cleanly when crew_mirror_request is the ONLY pending request', async () => {
		const imageBlob = 'A'.repeat(CREW_FEDERATION_MAX_FRAME_BYTES + 16_384);
		expect(Buffer.byteLength(imageBlob, 'utf8')).toBeGreaterThan(CREW_FEDERATION_MAX_FRAME_BYTES);

		const server = await startRawWsServer((sendRaw, rawMsg) => {
			const req = JSON.parse(rawMsg) as { type: string; requestId?: string };
			if (req.type === CREW_MIRROR_REQUEST_TYPE) {
				// Push an unsolicited >256 KB broadcast event while crew_mirror_request is the ONLY pending request
				sendRaw(
					JSON.stringify({
						type: 'queue_changed',
						sessionId: 'sess-1',
						items: [{ id: 'q-1', imageBase64: imageBlob }],
					})
				);
				// Follow with the valid bounded crew_mirror_result reply
				sendRaw(
					JSON.stringify({
						type: CREW_MIRROR_RESULT_TYPE,
						requestId: req.requestId,
						success: true,
						supported: true,
						snapshot: { tasks: [] },
					})
				);
			}
		});
		cleanups.push(server.close);

		const receivedFrames: Array<Record<string, unknown>> = [];
		const conn = new BridgeConnection({
			endpoint: { port: server.port, token: 'tok', cliSecret: 'sec' },
			timeoutMs: 2000,
			onFrame: (frame) => {
				receivedFrames.push(frame);
			},
		});
		await conn.connect();
		cleanups.push(async () => conn.disconnect());

		const crewReply = await conn.sendCommand<{ type: string; success: boolean }>(
			{ type: CREW_MIRROR_REQUEST_TYPE, maxTasks: 4, includeRoster: false },
			CREW_MIRROR_RESULT_TYPE,
			2000
		);
		expect(crewReply.type).toBe(CREW_MIRROR_RESULT_TYPE);
		expect(crewReply.success).toBe(true);
		expect(receivedFrames).toHaveLength(1);
		expect(receivedFrames[0].type).toBe('queue_changed');
	});
});
