/**
 * TCP connections for a paired Federation peer: its browser tabs load through this machine.
 *
 * Only a device paired for Federation gets here, and only while the owner of this computer allows
 * that device its network (Remote Desktop Access > Paired devices). A device paired to control
 * Maestro (Lite, a phone) is refused. Link-local and cloud metadata addresses are refused for
 * everybody (`address-filter.ts`). Each open and each refusal is logged here, on the host: the
 * device, the target, and the result, never what was asked for or sent.
 */

import { connect } from 'node:net';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { createWebSocketStream } from 'ws';
import { CONNECT_TCP_PATH } from '../../lite/pairing/protocol';
import { checkedLookup, type ResolveHost } from '../../browser-tunnel/address-filter';
import { splice } from '../../browser-tunnel/local-proxy';
import { logger } from '../../utils/logger';
import {
	formatTcpTarget,
	parseTcpTarget,
	TCP_DIAL_FAILED_CLOSE_CODE,
	TCP_NETWORK_OFF_CLOSE_CODE,
	TCP_OPEN_FRAME,
	TCP_REFUSED_CLOSE_CODE,
	TCP_TARGET_HEADER,
} from '../../../shared/pairedTcp';

const LOG_CONTEXT = 'PairedTcp';
const DIAL_TIMEOUT_MS = 10_000;
/** How soon an open connection notices that its device was unpaired some other way. */
const ADMISSION_RECHECK_MS = 2_000;

export interface TcpAdmission {
	/** `network-off`: paired for Federation, and the owner does not allow it the network. */
	verdict: 'granted' | 'refused' | 'network-off' | 'unknown';
	/** The device's name, for the log. */
	device?: string;
}

export interface PairedTcpRouteOptions {
	admission: (request: FastifyRequest) => TcpAdmission;
	/** Call back when a device may have lost its access. Answers the unsubscribe. */
	onAccessReduced?: (request: FastifyRequest, listener: () => void) => () => void;
	resolve?: ResolveHost;
}

export function registerPairedTcpRoute(
	scope: FastifyInstance,
	{ admission, onAccessReduced, resolve }: PairedTcpRouteOptions
): void {
	scope.get(CONNECT_TCP_PATH, { websocket: true }, (socket, request) => {
		socket.on('error', () => socket.terminate());
		const header = request.headers[TCP_TARGET_HEADER];
		const target = typeof header === 'string' ? parseTcpTarget(header) : undefined;
		const { verdict, device = 'unknown device' } = admission(request);
		const log = (level: 'info' | 'warn', result: string) =>
			logger[level](`Browser tunnel: ${result}`, LOG_CONTEXT, {
				device,
				...(target ? { target: formatTcpTarget(target) } : {}),
				result,
			});
		const refuse = (reason: TcpAdmission['verdict']) => {
			if (reason === 'network-off') {
				log('warn', 'refused, network access is off for this device');
				socket.close(TCP_NETWORK_OFF_CLOSE_CODE, 'Network access is off for this device');
			} else {
				log('warn', 'refused, no Federation access');
				socket.close(TCP_REFUSED_CLOSE_CODE, 'Federation access was not granted');
			}
		};
		if (verdict !== 'granted') {
			refuse(verdict);
			return;
		}
		let ended = false;
		const recheck = () => {
			const now = admission(request).verdict;
			if (ended || now === 'granted' || now === 'unknown') return;
			ended = true;
			refuse(now);
			// The peer may be slow to answer the close, or not mean to.
			socket.terminate();
		};
		const timer = setInterval(recheck, ADMISSION_RECHECK_MS);
		timer.unref();
		const stopListening = onAccessReduced?.(request, recheck);
		socket.once('close', () => {
			ended = true;
			clearInterval(timer);
			stopListening?.();
		});

		if (header === undefined) {
			log('info', 'ready');
			socket.send(TCP_OPEN_FRAME);
			return;
		}
		const failed = (code: string) => {
			if (ended) return;
			log('warn', `not opened, ${code}`);
			socket.close(TCP_DIAL_FAILED_CLOSE_CODE, code);
		};
		if (!target) {
			failed('EINVAL');
			return;
		}
		const fail = (error: NodeJS.ErrnoException) => failed(error.code ?? 'EFAILED');
		checkedLookup(target.host, resolve).then((lookup) => {
			// The device can leave, or lose its access, while the name is looked up.
			if (ended) return;
			const upstream = connect({ ...target, lookup, timeout: DIAL_TIMEOUT_MS });
			upstream.setNoDelay(true);
			const onError = (error: NodeJS.ErrnoException) => {
				upstream.destroy();
				fail(error);
			};
			const onTimeout = () => onError(Object.assign(new Error('timeout'), { code: 'ETIMEDOUT' }));
			upstream.once('error', onError);
			upstream.once('timeout', onTimeout);
			socket.once('close', () => upstream.destroy());
			upstream.once('connect', () => {
				if (ended) {
					upstream.destroy();
					return;
				}
				upstream.removeListener('error', onError);
				upstream.removeListener('timeout', onTimeout);
				upstream.setTimeout(0);
				log('info', 'opened');
				socket.send(TCP_OPEN_FRAME);
				splice(createWebSocketStream(socket), upstream);
			});
		}, fail);
	});
}
