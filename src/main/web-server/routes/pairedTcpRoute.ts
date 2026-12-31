/**
 * TCP connections for a paired Federation peer: its browser tabs load through this machine.
 *
 * Only a device paired for Federation gets here. That grant already lets it run agents on this
 * machine, which can open any connection the user can, so this adds a path and no new reach. A
 * device paired to control Maestro (Lite, a phone) is refused.
 */

import { connect } from 'node:net';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { createWebSocketStream } from 'ws';
import { CONNECT_TCP_PATH } from '../../lite/pairing/protocol';
import { splice } from '../../browser-tunnel/local-proxy';
import {
	parseTcpTarget,
	TCP_DIAL_FAILED_CLOSE_CODE,
	TCP_OPEN_FRAME,
	TCP_REFUSED_CLOSE_CODE,
	TCP_TARGET_HEADER,
} from '../../../shared/pairedTcp';

const DIAL_TIMEOUT_MS = 10_000;
/** How soon an open connection notices that its device was unpaired. */
const ADMISSION_RECHECK_MS = 2_000;

export type TcpAdmission = 'granted' | 'refused' | 'unknown';

export function registerPairedTcpRoute(
	scope: FastifyInstance,
	admission: (request: FastifyRequest) => TcpAdmission
): void {
	scope.get(CONNECT_TCP_PATH, { websocket: true }, (socket, request) => {
		socket.on('error', () => socket.terminate());
		const refuse = () => socket.close(TCP_REFUSED_CLOSE_CODE, 'Federation access was not granted');
		if (admission(request) !== 'granted') {
			refuse();
			return;
		}
		const recheck = setInterval(() => {
			if (admission(request) !== 'refused') return;
			refuse();
			// The peer may be slow to answer the close, or not mean to.
			socket.terminate();
		}, ADMISSION_RECHECK_MS);
		recheck.unref();
		socket.once('close', () => clearInterval(recheck));

		const header = request.headers[TCP_TARGET_HEADER];
		if (header === undefined) {
			socket.send(TCP_OPEN_FRAME);
			return;
		}
		const target = typeof header === 'string' ? parseTcpTarget(header) : undefined;
		if (!target) {
			socket.close(TCP_DIAL_FAILED_CLOSE_CODE, 'EINVAL');
			return;
		}
		const upstream = connect({ ...target, timeout: DIAL_TIMEOUT_MS });
		upstream.setNoDelay(true);
		const failed = (code: string) => {
			upstream.destroy();
			socket.close(TCP_DIAL_FAILED_CLOSE_CODE, code);
		};
		const onError = (error: NodeJS.ErrnoException) => failed(error.code ?? 'EFAILED');
		const onTimeout = () => failed('ETIMEDOUT');
		const onGone = () => upstream.destroy();
		upstream.once('error', onError);
		upstream.once('timeout', onTimeout);
		socket.once('close', onGone);
		upstream.once('connect', () => {
			upstream.removeListener('error', onError);
			upstream.removeListener('timeout', onTimeout);
			upstream.setTimeout(0);
			socket.send(TCP_OPEN_FRAME);
			splice(createWebSocketStream(socket), upstream);
		});
	});
}
