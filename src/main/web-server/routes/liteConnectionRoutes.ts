import type { FastifyInstance, FastifyRequest } from 'fastify';
import path from 'node:path';
import { existsSync } from 'node:fs';
import fastifyStatic from '@fastify/static';
import { CONNECT_PATH, ADMISSION_HEADER } from '../../lite/pairing/protocol';
import type { PairingHost } from '../../lite/pairing/host';
import { bindPairedDeviceAuth } from '../auth/web-login-policy';
import {
	ERROR_RESPONSE_CACHE_CONTROL,
	isContentHashedAsset,
	mayCacheAssetResponse,
} from '../asset-cache-policy';
import { registerAssetCompression } from '../asset-compression';

/** Use private immutable caching on admission-gated mounts so shared edge proxies never cache gated assets. */
const PRIVATE_IMMUTABLE_ASSET_CACHE_CONTROL = 'private, max-age=31536000, immutable';

import { StaticRoutes } from './staticRoutes';

import { FileRoutes } from './fileRoutes';
import { MediaRoutes } from './mediaRoutes';
import { ImageRoutes } from './imageRoutes';
import { ConcertoRoutes } from './concertoRoutes';
import type { ApiRoutes } from './apiRoutes';
import type { WsRoute } from './wsRoute';
import { registerLiteRoutes, type RemoteHostStatus } from './liteRoutes';

/** Dedicated paired-device routes reuse the production application without changing legacy account policy.
 */
export function registerLiteConnectionRoutes(
	server: FastifyInstance,
	options: {
		getHost: (request?: FastifyRequest) => PairingHost | undefined;
		isHostTemporarilyUnavailable?: () => boolean;
		webDesktopPath: string | null;
		webAssetsPath: string | null;
		apiRoutes: ApiRoutes;
		wsRoute: WsRoute;
		getHostStatus: () => Promise<RemoteHostStatus>;
	}
): void {
	const token = CONNECT_PATH.slice(1);
	const resolveHost = (request: FastifyRequest) => options.getHost(request);
	const resolveDevice = (request: FastifyRequest) =>
		resolveHost(request)?.resolveDevice(
			request.headers[ADMISSION_HEADER],
			request.headers.host,
			request.ip,
			request.raw.socket.localAddress
		);
	const admissionStatus = (request: FastifyRequest): 'admitted' | 'unavailable' | 'revoked' => {
		const host = resolveHost(request);
		if (!host) {
			return options.isHostTemporarilyUnavailable?.() ? 'unavailable' : 'revoked';
		}
		return host.admissionStatus(
			request.headers[ADMISSION_HEADER],
			request.headers.host,
			request.ip,
			request.raw.socket.localAddress
		);
	};
	server.register(async (scope) => {
		scope.addHook('onRequest', async (request, reply) => {
			bindPairedDeviceAuth(request, () => {
				const device = resolveDevice(request);
				return device
					? {
							id: 'paired-device:' + device.id,
							username: 'paired-device',
							displayName: device.name,
						}
					: undefined;
			});
			reply.header('cache-control', 'no-store');
			const status = admissionStatus(request);
			if (status === 'unavailable') {
				const isPairedWsUpgrade =
					request.headers.upgrade?.toLowerCase() === 'websocket' &&
					request.routeOptions.url === `${CONNECT_PATH}/ws`;
				if (isPairedWsUpgrade) return;
				return reply.code(503).send({
					error: 'host-transport-unavailable',
					message: 'Host private transport is temporarily refreshing. Reconnecting automatically.',
				});
			}
			if (status !== 'admitted')
				return reply.code(403).send({
					error: 'device-pairing-required',
					message:
						'Pair this device with a temporary code and approve it on the host. A revoked device must pair again.',
				});
		});

		const assetsDir = options.webDesktopPath ? path.join(options.webDesktopPath, 'assets') : null;
		if (assetsDir && existsSync(assetsDir)) {
			// Serve content-hashed JS/CSS/font bundles with immutable caching so Lite doesn't
			// re-download the entire web-desktop bundle on every launch or reconnect.
			await scope.register(async (assetScope) => {
				registerAssetCompression(assetScope);
				assetScope.addHook('onSend', async (_request, reply, payload) => {
					if (
						!mayCacheAssetResponse(reply.statusCode) &&
						reply.getHeader('Cache-Control') === PRIVATE_IMMUTABLE_ASSET_CACHE_CONTROL
					) {
						reply.header('Cache-Control', ERROR_RESPONSE_CACHE_CONTROL);
					}
					return payload;
				});
				await assetScope.register(fastifyStatic, {
					root: assetsDir,
					prefix: CONNECT_PATH + '/desktop/assets/',
					decorateReply: false,
					setHeaders: (reply, filePath) => {
						if (isContentHashedAsset(assetsDir, filePath)) {
							reply.header('Cache-Control', PRIVATE_IMMUTABLE_ASSET_CACHE_CONTROL);
						}
					},
				});
			});
		}
		const iconsDir = options.webAssetsPath ? path.join(options.webAssetsPath, 'icons') : null;
		if (iconsDir && existsSync(iconsDir)) {
			await scope.register(fastifyStatic, {
				root: iconsDir,
				prefix: CONNECT_PATH + '/icons/',
				decorateReply: false,
			});
		}
		new StaticRoutes(token, options.webAssetsPath, options.webDesktopPath, token).registerRoutes(
			scope,
			true
		);

		registerLiteRoutes(scope, token, options.getHostStatus);
		options.apiRoutes.registerRoutes(scope, token);
		new FileRoutes(token).registerRoutes(scope);
		new MediaRoutes(token).registerRoutes(scope);
		new ImageRoutes(token).registerRoutes(scope);
		new ConcertoRoutes(token).registerRoutes(scope);
		options.wsRoute.registerRoute(scope, token, admissionStatus);
	});
}
