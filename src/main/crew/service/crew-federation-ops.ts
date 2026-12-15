/**
 * Cross-Machine Read-Only Federation Crew Mirror operations (Floor #7) extracted from `CrewService`.
 *
 * 100% Electron-free. Never writes remote peer data into `crew-cache.sqlite` and performs
 * zero remote write RPCs.
 */

import type { CrewFederationSnapshotRequest } from '../../../shared/crew/ipc';
import type {
	CrewFederationPeerSnapshot,
	CrewFederationPeerSummary,
	CrewGraphModel,
} from '../../../shared/crew/types';
import { buildLocalCrewMirrorEgressPayload } from '../federation-crew-mirror';
import type { CrewServiceContext } from './crew-service-context';

/** List configured/connected remote hosted peers (memory-only, read-only). */
export function listFederationPeersOp(ctx: CrewServiceContext): CrewFederationPeerSummary[] {
	ctx.requireCrew();
	return ctx.federationMirror.listPeers();
}

/**
 * Fetch or return the memory-only read-only Crew snapshot for one hosted remote peer.
 * NEVER persists to `crew-cache.sqlite` and performs zero remote write RPCs (Floor #7).
 */
export async function getFederationPeerSnapshotOp(
	ctx: CrewServiceContext,
	req: CrewFederationSnapshotRequest
): Promise<CrewFederationPeerSnapshot | null> {
	ctx.requireCrew();
	const peerId = typeof req?.peerId === 'string' ? req.peerId.trim() : '';
	if (!peerId) {
		throw new Error('peerId is required');
	}
	const cached = ctx.federationMirror.getPeerSnapshot(peerId);
	if (cached && !cached.stale && !cached.offline) {
		return cached;
	}
	// Refresh on-demand via pollAllPeers if this peer is connected
	await ctx.federationMirror.pollAllPeers();
	return ctx.federationMirror.getPeerSnapshot(peerId);
}

/**
 * Build a bounded (`<= 256 KB`), DLP-scrubbed, commercial-only Crew mirror snapshot
 * for egress over Maestro's authenticated SSH-forwarded WS host (`CrewMirrorProvider`).
 */
export function buildLocalMirrorEgressSnapshotOp(
	ctx: CrewServiceContext,
	options: {
		maxTasks?: number;
		includeRoster?: boolean;
	} = {}
): Record<string, unknown> {
	ctx.requireCrew();
	const ledger = ctx.getLedgerForCompartment(null);
	const wsEnclaveMeta = ctx.buildWorkspaceEnclaveMetaMap(ledger);
	const tasks = ctx
		.listTasks({ limit: options.maxTasks ?? 16, workspaceScope: 'all' })
		.filter((task) =>
			ctx.isWorkspaceAllowedForCompartment(task.workspaceHash, null, wsEnclaveMeta)
		);
	const roster =
		options.includeRoster === false
			? []
			: ctx.buildMergedRoster({ workspaceScope: 'all' }, { skipSync: ctx.readOnly });
	const meter = ctx.getMeter({ includeAcknowledged: false, workspaceScope: 'all' });
	const commercialAlerts = meter.alerts.filter(
		(alert) =>
			!alert.enclaveId &&
			ctx.isWorkspaceAllowedForCompartment(alert.workspaceId, null, wsEnclaveMeta)
	);
	const graphsByTaskId: Record<string, CrewGraphModel> = {};
	for (const task of tasks.slice(0, 8)) {
		const graph = ctx.getTaskGraph({ taskId: task.taskId, sanitized: true });
		if (graph) {
			graphsByTaskId[task.taskId] = graph;
		}
	}
	return buildLocalCrewMirrorEgressPayload({
		tasks,
		roster,
		alerts: commercialAlerts,
		graphsByTaskId,
		maxTasks: options.maxTasks,
		includeRoster: options.includeRoster,
		nowMs: ctx.now(),
	});
}
