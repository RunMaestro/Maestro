import type { WebServer } from '../WebServer';
import type { WebServerFactoryDependencies } from '../web-server-factory';
import { logger } from '../../utils/logger';
import { isWebContentsAvailable } from '../../utils/safe-send';
import { createRendererBridge } from './remoteRequest';
import { broadcastBridgeEvent } from '../handlers/bridgeHandlers';
import type { MovementStateSnapshot } from '../../../shared/movement-types';
import type {
	ConcertoDesignerAction,
	ConcertoDesignerActionResult,
	ConcertoDesignerFrameSnapshot,
	MovementDesignerInspection,
} from '../../../shared/concerto-html';
import {
	applyCadenzaHtmlPayload,
	applyMovementHtmlPayload,
	getConcertoHtmlDocumentRevision,
} from '../../concerto-html';

export function registerCadenzaMovementCallbacks(
	server: WebServer,
	deps: Pick<WebServerFactoryDependencies, 'settingsStore' | 'getMainWindow' | 'deliverCadenza'>
): void {
	const { settingsStore, getMainWindow, deliverCadenza } = deps;
	const bridge = createRendererBridge(getMainWindow);
	const isConcertoEnabled = () =>
		settingsStore.get<{ concerto?: boolean }>('encoreFeatures', {}).concerto === true;

	// Movement updates and designer inspections both depend on the renderer's
	// current HTML revision. Serialize them so an update cannot replace the
	// document between an inspection request and its compositor capture.
	let pendingMovementRendererOperation: Promise<void> | undefined;
	const enqueueMovementRendererOperation = <T>(operation: () => Promise<T>): Promise<T> => {
		const previousOperation = pendingMovementRendererOperation;
		const operationPromise = previousOperation ? previousOperation.then(operation) : operation();
		const completion = operationPromise.then(
			() => undefined,
			() => undefined
		);
		pendingMovementRendererOperation = completion;
		void completion.finally(() => {
			if (pendingMovementRendererOperation === completion) {
				pendingMovementRendererOperation = undefined;
			}
		});
		return operationPromise;
	};

	server.registerCallbacks({
		cadenzaView: async (params) => {
			if (!isConcertoEnabled()) return false;
			applyCadenzaHtmlPayload(params);
			if (deliverCadenza?.(params)) return true;
			return bridge.send('cadenzaView', 'remote:cadenza', params);
		},

		movementView: async (params) =>
			enqueueMovementRendererOperation(async () => {
				if (!isConcertoEnabled()) return false;
				if (
					params.op !== 'begin' &&
					params.id &&
					params.viewType === 'html' &&
					params.body === undefined &&
					getConcertoHtmlDocumentRevision('movement', params.id) === null
				) {
					logger.warn(
						`HTML movement '${params.id}' requires a body when changing view type`,
						'WebServer'
					);
					return false;
				}
				const mainWindow = getMainWindow();
				if (!mainWindow || !isWebContentsAvailable(mainWindow)) {
					logger.warn(
						mainWindow
							? 'webContents is not available for movementView'
							: 'mainWindow is null for movementView',
						'WebServer'
					);
					return false;
				}
				const routedParams = applyMovementHtmlPayload(params);
				// Fan out to web-desktop browser clients as well (see #1442).
				broadcastBridgeEvent('remote:movement', [routedParams]);
				return bridge.request<boolean>('movementView', 'remote:movement', {
					fallback: false,
					parse: (raw) => raw === true,
					timeoutMs: 4000,
					args: [routedParams],
				});
			}),

		getMovementState: async () => {
			if (!isConcertoEnabled()) return null;
			return bridge.request<MovementStateSnapshot | null>(
				'getMovementState',
				'remote:getMovementState',
				{
					fallback: null,
					parse: (raw) => (raw as MovementStateSnapshot) ?? null,
					timeoutMs: 3000,
				}
			);
		},

		getMovementDesignerInspection: async (id) =>
			enqueueMovementRendererOperation(async () => {
				if (!isConcertoEnabled()) return null;
				const mainWindow = getMainWindow();
				if (!mainWindow || !isWebContentsAvailable(mainWindow)) return null;
				const expectedRevision = getConcertoHtmlDocumentRevision('movement', id);
				if (expectedRevision === null) return null;
				const frame = await bridge.request<ConcertoDesignerFrameSnapshot | null>(
					'getMovementDesignerInspection',
					'remote:getMovementDesignerInspection',
					{
						fallback: null,
						parse: (raw) => (raw as ConcertoDesignerFrameSnapshot) ?? null,
						timeoutMs: 4000,
						args: [id, expectedRevision],
					}
				);
				if (!frame) return null;
				const image = await mainWindow.webContents.capturePage({
					x: Math.max(0, Math.floor(frame.rect.x)),
					y: Math.max(0, Math.floor(frame.rect.y)),
					width: Math.max(1, Math.floor(frame.rect.width)),
					height: Math.max(1, Math.floor(frame.rect.height)),
				});
				const imageSize = image.getSize();
				const inspection: MovementDesignerInspection = {
					id,
					ready: frame.ready,
					viewport: frame.viewport,
					image: {
						width: imageSize.width,
						height: imageSize.height,
						scaleFactor:
							frame.viewport.width > 0
								? Number((imageSize.width / frame.viewport.width).toFixed(3))
								: 1,
					},
					logs: frame.logs,
					imageDataUrl: image.toDataURL(),
				};
				return inspection;
			}),

		interactMovementDesigner: async (id: string, action: ConcertoDesignerAction) => {
			const unavailable = (message: string): ConcertoDesignerActionResult => ({
				ok: false,
				action: action.kind,
				selector: action.selector,
				message,
			});
			if (!isConcertoEnabled()) return unavailable('Concerto is disabled');
			const mainWindow = getMainWindow();
			if (!mainWindow || !isWebContentsAvailable(mainWindow)) {
				return unavailable('Maestro renderer is unavailable');
			}
			const expectedRevision = getConcertoHtmlDocumentRevision('movement', id);
			if (expectedRevision === null) {
				return unavailable(`HTML movement '${id}' is unavailable`);
			}
			return bridge.request<ConcertoDesignerActionResult>(
				'interactMovementDesigner',
				'remote:interactMovementDesigner',
				{
					unavailableFallback: unavailable('Maestro renderer is unavailable'),
					fallback: unavailable('Designer action timed out'),
					parse: (raw) => raw as ConcertoDesignerActionResult,
					timeoutMs: 4000,
					args: [id, action, expectedRevision],
				}
			);
		},
	});
}
