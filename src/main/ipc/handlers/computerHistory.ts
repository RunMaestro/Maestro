/**
 * Computer History IPC (`computerHistory:*`).
 *
 * Thin pass-throughs to the one ComputerHistoryService (the CLI's WS writes
 * reach the same instance). DESKTOP-ONLY: every `computerHistory:` channel is
 * on BRIDGE_DENIED_CHANNELS (D15), so a browser cannot call these verbs
 * through `bridge.invoke`. The store FILES are guarded separately: for web
 * clients, bridgePathGuard.ts refuses any bridge call whose arguments point
 * inside the store or at the CLI discovery file, and any write that would
 * flip the Computer History flag.
 */

import { ipcMain } from 'electron';
import { createHandlerOpts, requireDependency, withIpcErrorLogging } from '../../utils/ipcHandler';
import { getComputerHistoryService } from '../../computer-history';
import type { ComputerHistoryService } from '../../computer-history';
import { getSettingsStore } from '../../stores';
import { requireEncoreFeature } from '../../../shared/encoreFeatureDefaults';
import { compileGrep } from '../../../shared/computer-history/reader';
import type { ComputerHistoryConfigPatch } from '../../../shared/computer-history/config';
import { isDigestKind, type DigestKind } from '../../../shared/computer-history/paths';
import type {
	CaptureRuleAction,
	CaptureRuleMatch,
	StoredEventKind,
} from '../../../shared/computer-history/types';

const LOG_CONTEXT = '[ComputerHistory]';

/** Query payload over IPC: a RegExp cannot cross the boundary, so grep is a string. */
export interface ComputerHistoryQueryRequest {
	sinceMs?: number;
	untilMs?: number;
	apps?: string[];
	kinds?: StoredEventKind[];
	grep?: string;
	limit?: number;
}

/** A time range over IPC (ms since epoch; either end open). */
export interface ComputerHistoryRangeRequest {
	sinceMs?: number;
	untilMs?: number;
}

let serviceFactory: (() => ComputerHistoryService | null) | null = null;

/**
 * Register a lazy service factory so status, read, and clear IPC handlers can
 * instantiate ComputerHistoryService on demand even when recording is off at boot.
 */
export function setComputerHistoryServiceFactory(
	factory: (() => ComputerHistoryService | null) | null
): void {
	serviceFactory = factory;
}

const resolveService = (): ComputerHistoryService | null =>
	getComputerHistoryService() ?? serviceFactory?.() ?? null;

const requireService = (): ComputerHistoryService =>
	requireDependency(
		resolveService,
		'Computer History',
		'Computer History is not available in this session'
	);

const opts = createHandlerOpts(LOG_CONTEXT);

/**
 * Writes that drive or reconfigure the recorder refuse while Computer History
 * is off (the CLI's WS verbs check the same flag). Status, reads, and `clear`
 * stay open: deleting what was recorded is always the user's right, and the
 * tile's settings body only renders once the feature is on.
 */
function requireEnabledService(): ComputerHistoryService {
	requireEncoreFeature(getSettingsStore(), 'computerHistory', 'ComputerHistoryDisabled');
	return requireService();
}

export function registerComputerHistoryHandlers(): void {
	ipcMain.handle(
		'computerHistory:status',
		withIpcErrorLogging(opts('status'), async () => requireService().status())
	);
	ipcMain.handle(
		'computerHistory:getConfig',
		withIpcErrorLogging(opts('getConfig'), async () => requireService().getConfig())
	);
	ipcMain.handle(
		'computerHistory:setConfig',
		withIpcErrorLogging(opts('setConfig'), async (patch: ComputerHistoryConfigPatch) =>
			requireEnabledService().setConfig(patch ?? {})
		)
	);
	ipcMain.handle(
		'computerHistory:pause',
		withIpcErrorLogging(opts('pause'), async (forMs?: number | null) =>
			requireEnabledService().pause(forMs)
		)
	);
	ipcMain.handle(
		'computerHistory:resume',
		withIpcErrorLogging(opts('resume'), async () => requireEnabledService().resume())
	);
	ipcMain.handle(
		'computerHistory:listRules',
		withIpcErrorLogging(opts('listRules'), async () => requireService().listRules())
	);
	ipcMain.handle(
		'computerHistory:addRule',
		withIpcErrorLogging(
			opts('addRule'),
			async (match: CaptureRuleMatch, value: string, action?: CaptureRuleAction) =>
				requireEnabledService().addRule(match, value, action ?? 'ignore')
		)
	);
	ipcMain.handle(
		'computerHistory:removeRule',
		withIpcErrorLogging(opts('removeRule'), async (idOrValue: string, action?: CaptureRuleAction) =>
			requireEnabledService().removeRule(idOrValue, action)
		)
	);
	ipcMain.handle(
		'computerHistory:clear',
		withIpcErrorLogging(opts('clear'), async (options: { sinceMs?: number; all?: boolean }) =>
			requireService().clear(options ?? {})
		)
	);
	ipcMain.handle(
		'computerHistory:requestAccessibility',
		withIpcErrorLogging(opts('requestAccessibility'), async () =>
			requireEnabledService().requestAccessibility()
		)
	);
	ipcMain.handle(
		'computerHistory:query',
		withIpcErrorLogging(opts('query'), async (request: ComputerHistoryQueryRequest) => {
			const r = request ?? {};
			return requireService().query({
				sinceMs: r.sinceMs,
				untilMs: r.untilMs,
				apps: r.apps,
				kinds: r.kinds,
				grep: compileGrep(r.grep),
				limit: r.limit,
			});
		})
	);
	ipcMain.handle(
		'computerHistory:activity',
		withIpcErrorLogging(opts('activity'), async (range: ComputerHistoryRangeRequest) =>
			requireService().activity({ sinceMs: range?.sinceMs, untilMs: range?.untilMs })
		)
	);
	ipcMain.handle(
		'computerHistory:overview',
		withIpcErrorLogging(opts('overview'), async (range: ComputerHistoryRangeRequest) =>
			requireService().overview({ sinceMs: range?.sinceMs, untilMs: range?.untilMs })
		)
	);
	ipcMain.handle(
		'computerHistory:knownApps',
		withIpcErrorLogging(opts('knownApps'), async () => requireService().knownApps())
	);
	ipcMain.handle(
		'computerHistory:digests',
		withIpcErrorLogging(
			opts('digests'),
			async (
				request: ComputerHistoryRangeRequest & { kind?: DigestKind; limit?: number; grep?: string }
			) => {
				const r = request ?? {};
				return requireService().digestsWithBodies({
					sinceMs: r.sinceMs,
					untilMs: r.untilMs,
					kind: isDigestKind(r.kind) ? r.kind : undefined,
					limit: r.limit,
					grep: typeof r.grep === 'string' ? r.grep : undefined,
				});
			}
		)
	);
}
