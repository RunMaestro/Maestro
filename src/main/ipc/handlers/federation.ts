/**
 * Federation peer mirror IPC (`federation:*`): the desktop's mirror of its Federation peers
 * (FED-SSH-05), `federation:act`, the input that drives a mirrored agent, and `federation:lift`,
 * the desktop's "Move to Host" (FED-SSH-06), `federation:setupHost`, its setup step and Start
 * Host (install the CLI on the remote and start the host), and `federation:history*`, the History panel of a
 * mirrored agent (paged, filtered, and graphed here by `src/main/federation/peer-history.ts`).
 *
 * Thin pass-throughs to the one `PeerMirrorService` (`src/main/federation/`); the CLI bridge
 * reaches the same instance. Before boot starts the service (and after quit stops it) there is
 * none: `status` answers `{ enabled: false }`, the reads answer empty, and the calls that need a
 * peer refuse with `FEDERATION_NOT_RUNNING_MESSAGE`. Pushes go out on `federation:event` and
 * `federation:reset` (see `src/main/federation/index.ts`).
 *
 * DESKTOP-ONLY: no `federation:` channel is on the web-desktop allowlist (`bridgeDenyList.ts`).
 */

import { app, ipcMain } from 'electron';
import { hostStatusFromDesktop, type DesktopHostStatusAnswer } from '../../federation/host-status';
import { FEDERATION_NOT_RUNNING_MESSAGE } from '../../../shared/federationCommands';
import type {
	MirroredPeerAddress,
	MirrorPeerSummary,
} from '../../../shared/maestro-lib/client/peer-mirror';
import type { LogEntryRecord } from '../../../shared/maestro-lib/store/transcript';
import {
	FEDERATION_AUTO_CHANNEL,
	autoFederationSnapshot,
	getPeerMirrorService,
	runAutoFederationNow,
	onMirrorPush,
	setAutoFederation,
	setComeHomeRunner,
	type PeerMirrorService,
} from '../../federation';
import { AutoFederationCoordinator } from '../../federation/auto-federation';
import { getDispatchCallbackRegistry } from '../../dispatch-callbacks';
import { feedHostedTurnToDispatchCallbacks } from '../../dispatch-callbacks/hosted-turn-feed';
import { createComeHomeRunner, type ComeHomeReport } from '../../federation/come-home';
import { COME_HOME_REPORT_CHANNEL } from '../../../shared/federationComeHome';
import type { AutoFederationSnapshot } from '../../../shared/federationAuto';
import { followHostingSetting, type HostingSetting } from '../../federation/hosting-gate';
import type { AgentRecord } from '../../../shared/maestro-lib/store/records';
import type { SshRemoteConfig } from '../../../shared/types';
import { isAgentBusy } from '../../utils/agent-busy';
import { captureException } from '../../utils/sentry';
import type { SafeSendFn } from '../../utils/safe-send';
import {
	buildDesktopSetupHostDeps,
	setupHostFromDesktop,
	type DesktopSetupHostAnswer,
	type DesktopSetupHostOptions,
} from '../../federation/setup-host';
import { resolveBundledCliPathSync } from '../../maestro-cli-manager';
import {
	stopHostFromDesktop,
	type DesktopStopHostAnswer,
	type DesktopStopHostOptions,
} from '../../federation/stop-host';
import { parsePeerAgentAction } from '../../../shared/maestro-lib/client/peer-actions';
import { resolveToDataUrl } from '../../storage/session-image-store';
import type {
	PeerActionAnswer,
	PeerMirrorSnapshot,
	PeerReconnectResult,
	TranscriptReadOptions,
} from '../../federation/peer-mirror-service';
import {
	buildDesktopLiftDeps,
	holdHostConnections,
	liftAgentFromDesktop,
	returnAgentFromDesktop,
	type DesktopLiftAnswer,
	type DesktopReturnAnswer,
	type DesktopLiftOptions,
	type DesktopLiftRuntime,
} from '../../federation/lift';
import { withIpcErrorLogging } from '../../utils/ipcHandler';
import { setFederationWindow } from '../../federation/federation-window';
import {
	historyLookbackCutoff,
	isHistoryEntryType,
	type PaginatedResult,
} from '../../../shared/history';
import {
	hostedCueScopeAgents,
	withHostedCueRuns,
	type CueHistoryEntriesQuery,
	type CueHistoryGroupsQuery,
} from '../../utils/cue-history-merge';
import type { HistoryEntry, HistoryEntryType } from '../../../shared/types';
import {
	pagePeerHistory,
	peerHistoryGraph,
	peerHistoryOffset,
	type PeerHistoryPageQuery,
} from '../../federation/peer-history';
import type { HistoryGraphData } from '../../utils/history-bucket-builder';

/** What `federation:lift` reads: the stores, the live processes, and the window. */
export type FederationHandlerDeps = Omit<DesktopLiftRuntime, 'service'> & {
	/** The `federationAutoMove` setting (off by default; on only once the person opts in). */
	readAutoMove(): boolean;
	/**
	 * The hosted agents setting: the coordinator runs only while it is on. Off, every moved agent
	 * comes home (`federation:comeHome`).
	 */
	hosting: HostingSetting;
	/** Call `onChange` when the stored agents change. Returns the unsubscribe. */
	watchSessions?(onChange: () => void): () => void;
	/** The all-windows push, for the automatic Federation snapshot. */
	safeSend?: SafeSendFn;
	/**
	 * This machine's Cue runs, as History rows (`getCueHistoryEntries()`, `getCueHistoryGroups()`).
	 * A hosted agent's Cue subscriptions run here, so its History panel lists them beside the
	 * host's entries, as a local agent's panel does. Injected for the reason `history.ts` gives:
	 * no static edge to the Cue SQLite layer.
	 */
	getCueHistoryEntries?: CueHistoryEntriesQuery;
	getCueHistoryGroups?: CueHistoryGroupsQuery;
	/** Store the SSH remote list: Stop Host and Remove Host switch the remote's Federation off. */
	writeSshRemotes?(remotes: SshRemoteConfig[]): void;
};

const LOG_CONTEXT = '[Federation]';

/**
 * A send's images as the bytes a local spawn would hand the provider. A staged image the store
 * already relocated (after a restart, or replayed from a transcript) is a `maestro-image://` ref
 * into THIS machine's store, which the host cannot read. A local or SSH turn resolves it at spawn
 * (`parseDataUrl()`), so a hosted turn resolves it here, before the action leaves. A ref whose file
 * is gone is dropped, as the local spawn drops it.
 */
export async function inlineSendImageRefs(action: unknown): Promise<unknown> {
	if (!action || typeof action !== 'object') return action;
	const raw = action as Record<string, unknown>;
	if (raw.kind === 'send' && Array.isArray(raw.images)) {
		return { ...raw, images: await inlineImageList(raw.images) };
	}
	// A queued card's Edit carries the images it keeps, which may be refs into this store too.
	const edit = raw.edit as Record<string, unknown> | undefined;
	if (
		raw.kind === 'edit-queued' &&
		edit &&
		typeof edit === 'object' &&
		Array.isArray(edit.images)
	) {
		return { ...raw, edit: { ...edit, images: await inlineImageList(edit.images) } };
	}
	return action;
}

/** Each string ref as its data URL; a ref whose file is gone is dropped, as a local spawn drops it. */
async function inlineImageList(list: unknown[]): Promise<unknown[]> {
	const images: unknown[] = [];
	for (const image of list) {
		if (typeof image !== 'string') {
			images.push(image);
			continue;
		}
		const inline = await resolveToDataUrl(image);
		if (inline) images.push(inline);
	}
	return images;
}

function opts(operation: string) {
	return { context: LOG_CONTEXT, operation };
}

function requireService(): PeerMirrorService {
	const service = getPeerMirrorService();
	if (!service) throw new Error(FEDERATION_NOT_RUNNING_MESSAGE);
	return service;
}

function requireId(value: unknown, label: string): string {
	if (typeof value !== 'string' || !value.trim()) throw new Error(`Missing ${label}`);
	return value;
}

function readPeerAddress(value: unknown): MirroredPeerAddress {
	if (value && typeof value === 'object' && 'remoteId' in value) {
		return { remoteId: requireId(value.remoteId, 'SSH remote id') };
	}
	return requireId(value, 'peer id');
}

function readTail(options: unknown): TranscriptReadOptions {
	if (!options || typeof options !== 'object') return {};
	const { tail } = options as { tail?: unknown };
	if (tail === undefined) return {};
	if (typeof tail !== 'number' || !Number.isInteger(tail) || tail < 0) {
		throw new Error('tail must be a whole number of entries');
	}
	return { tail };
}

/** The stored agent records, as plain objects: anything else in the list is skipped. */
function arrayOfRecords(value: unknown): Array<Record<string, unknown>> {
	return Array.isArray(value)
		? value.filter((item): item is Record<string, unknown> => !!item && typeof item === 'object')
		: [];
}

/** A lookback in hours, or null for all time. Anything else is all time. */
function readLookback(value: unknown): number | null {
	return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : null;
}

/** The entry types a History read keeps. Absent: every type; unknown names are dropped. */
function readTypes(value: unknown): HistoryEntryType[] | undefined {
	return Array.isArray(value) ? value.filter(isHistoryEntryType) : undefined;
}

function readHistoryQuery(query: unknown): PeerHistoryPageQuery {
	if (!query || typeof query !== 'object') return {};
	const raw = query as Record<string, unknown>;
	const pagination = raw.pagination as { offset?: unknown; limit?: unknown } | undefined;
	const whole = (value: unknown) =>
		typeof value === 'number' && Number.isInteger(value) && value >= 0 ? value : undefined;
	const offset = whole(pagination?.offset);
	const limit = whole(pagination?.limit);
	const types = readTypes(raw.types);
	return {
		lookbackHours: readLookback(raw.lookbackHours),
		...(types ? { types } : {}),
		hostKey: typeof raw.hostKey === 'string' && raw.hostKey ? raw.hostKey : null,
		...(raw.groupCue === true ? { groupCue: true } : {}),
		...(offset !== undefined || limit !== undefined
			? {
					pagination: {
						...(offset !== undefined ? { offset } : {}),
						...(limit !== undefined ? { limit } : {}),
					},
				}
			: {}),
	};
}

function readLiftOptions(options: unknown): DesktopLiftOptions {
	if (!options || typeof options !== 'object') return {};
	const { dryRun, withEnv } = options as { dryRun?: unknown; withEnv?: unknown };
	return { dryRun: dryRun === true, withEnv: withEnv === true };
}

export function registerFederationHandlers(deps: FederationHandlerDeps): void {
	const liftDeps = buildDesktopLiftDeps({ ...deps, service: getPeerMirrorService });
	// `maestro-cli federation conflicts|resolve` reach the settings sync through this window.
	setFederationWindow(deps.getMainWindow);
	ipcMain.handle(
		'federation:status',
		withIpcErrorLogging(
			opts('status'),
			async (): Promise<{ enabled: boolean }> => ({
				enabled: getPeerMirrorService() !== null,
			})
		)
	);
	ipcMain.handle(
		'federation:peers',
		withIpcErrorLogging(
			opts('peers'),
			async (): Promise<MirrorPeerSummary[]> => getPeerMirrorService()?.peers() ?? []
		)
	);
	ipcMain.handle(
		'federation:snapshot',
		withIpcErrorLogging(
			opts('snapshot'),
			async (): Promise<PeerMirrorSnapshot> => getPeerMirrorService()?.snapshot() ?? { peers: [] }
		)
	);
	ipcMain.handle(
		'federation:transcript',
		withIpcErrorLogging(
			opts('transcript'),
			async (
				peerId: unknown,
				agentId: unknown,
				tabId: unknown,
				options?: unknown
			): Promise<LogEntryRecord[]> =>
				requireService().transcript(
					readPeerAddress(peerId),
					requireId(agentId, 'agent id'),
					requireId(tabId, 'tab id'),
					readTail(options)
				)
		)
	);
	// A hosted agent's History: the host's entries, and this machine's Cue runs of the agent's
	// local record (a host serves no Cue runs), merged before the page, graph, and bar jump.
	const hostedHistory = async (
		peerId: unknown,
		agentId: unknown,
		lookbackHours: number | null | undefined,
		groupCue?: boolean
	): Promise<HistoryEntry[]> => {
		const peer = readPeerAddress(peerId);
		const agent = requireId(agentId, 'agent id');
		const entries = await requireService().history(peer, agent);
		const records = arrayOfRecords(deps.readSessions());
		const cutoff = historyLookbackCutoff(lookbackHours);
		return withHostedCueRuns(
			entries,
			{ entries: deps.getCueHistoryEntries, groups: deps.getCueHistoryGroups },
			typeof peer === 'string' ? hostedCueScopeAgents(records, peer, agent) : [],
			{ groupCue, since: cutoff > 0 ? cutoff : undefined }
		);
	};
	ipcMain.handle(
		'federation:historyPage',
		withIpcErrorLogging(
			opts('historyPage'),
			async (
				peerId: unknown,
				agentId: unknown,
				query?: unknown
			): Promise<PaginatedResult<HistoryEntry>> => {
				const read = readHistoryQuery(query);
				const entries = await hostedHistory(peerId, agentId, read.lookbackHours, read.groupCue);
				return pagePeerHistory(entries, read);
			}
		)
	);
	ipcMain.handle(
		'federation:historyGraph',
		withIpcErrorLogging(
			opts('historyGraph'),
			async (
				peerId: unknown,
				agentId: unknown,
				bucketCount: unknown,
				lookbackHours: unknown
			): Promise<HistoryGraphData> => {
				const lookback = readLookback(lookbackHours);
				const entries = await hostedHistory(peerId, agentId, lookback);
				const buckets = typeof bucketCount === 'number' ? bucketCount : 24;
				return peerHistoryGraph(entries, buckets, lookback);
			}
		)
	);
	ipcMain.handle(
		'federation:historyOffset',
		withIpcErrorLogging(
			opts('historyOffset'),
			async (
				peerId: unknown,
				agentId: unknown,
				timestamp: unknown,
				lookbackHours: unknown,
				types: unknown
			): Promise<number> => {
				if (typeof timestamp !== 'number' || !Number.isFinite(timestamp)) {
					throw new Error('timestamp must be a number');
				}
				const lookback = readLookback(lookbackHours);
				const entries = await hostedHistory(peerId, agentId, lookback);
				return peerHistoryOffset(entries, timestamp, lookback, readTypes(types));
			}
		)
	);
	// The History panel's Delete and Validate on a mirrored agent: the same edits `history:delete`
	// and `history:update` make on a local agent's History, made by its host.
	ipcMain.handle(
		'federation:historyDelete',
		withIpcErrorLogging(
			opts('historyDelete'),
			async (peerId: unknown, agentId: unknown, entryId: unknown): Promise<boolean> =>
				requireService().historyRemove(
					readPeerAddress(peerId),
					requireId(agentId, 'agent id'),
					requireId(entryId, 'entry id')
				)
		)
	);
	ipcMain.handle(
		'federation:historyUpdate',
		withIpcErrorLogging(
			opts('historyUpdate'),
			async (
				peerId: unknown,
				agentId: unknown,
				entryId: unknown,
				updates: unknown
			): Promise<boolean> => {
				const validated =
					updates && typeof updates === 'object'
						? (updates as { validated?: unknown }).validated
						: undefined;
				if (typeof validated !== 'boolean') throw new Error('validated must be a boolean');
				return requireService().historyUpdate(
					readPeerAddress(peerId),
					requireId(agentId, 'agent id'),
					requireId(entryId, 'entry id'),
					{ validated }
				);
			}
		)
	);
	ipcMain.handle(
		'federation:reconnect',
		withIpcErrorLogging(
			opts('reconnect'),
			async (peerId: unknown): Promise<PeerReconnectResult> => {
				const service = getPeerMirrorService();
				if (!service) return { ok: false, error: FEDERATION_NOT_RUNNING_MESSAGE };
				return service.reconnect(requireId(peerId, 'peer id'));
			}
		)
	);
	ipcMain.handle(
		'federation:act',
		withIpcErrorLogging(
			opts('act'),
			async (peerId: unknown, agentId: unknown, action: unknown): Promise<PeerActionAnswer> => {
				const service = getPeerMirrorService();
				const station = peerId !== null && typeof peerId === 'object' && 'remoteId' in peerId;
				if (station && (!service || !deps.hosting.isOn())) {
					return { ok: false, notSent: true, error: FEDERATION_NOT_RUNNING_MESSAGE };
				}
				if (!service) return { ok: false, error: FEDERATION_NOT_RUNNING_MESSAGE };
				return service.act(
					readPeerAddress(peerId),
					requireId(agentId, 'agent id'),
					parsePeerAgentAction(await inlineSendImageRefs(action))
				);
			}
		)
	);
	ipcMain.handle(
		'federation:lift',
		withIpcErrorLogging(
			opts('lift'),
			async (agentId: unknown, options?: unknown): Promise<DesktopLiftAnswer> =>
				liftAgentFromDesktop(requireId(agentId, 'agent id'), readLiftOptions(options), liftDeps)
		)
	);
	// Every moved agent comes home (hosting off): the window calls this once its agent list is
	// loaded, because each restore is written by that window. One run at a time. Starts no
	// mirror and no coordinator: it opens its own connection per remote, held while it polls a turn
	// running on the host, and released when it is done with that remote's agent.
	const comeHomeConnections = holdHostConnections(async (remoteId, peer) => {
		if (!liftDeps.connectHost) throw new Error(FEDERATION_NOT_RUNNING_MESSAGE);
		return liftDeps.connectHost(remoteId, peer);
	});
	const comeHomeLiftDeps = { ...liftDeps, connectHost: comeHomeConnections.connectHost };
	const comeHome = createComeHomeRunner({
		readAgents: liftDeps.readAgents,
		readRemotes: liftDeps.readRemotes,
		hostingEnabled: () => deps.hosting.isOn(),
		returnAgent: (agentId, options) => returnAgentFromDesktop(agentId, options, comeHomeLiftDeps),
		releaseConnection: comeHomeConnections.release,
		sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
		now: () => Date.now(),
	});
	setComeHomeRunner(comeHome);
	ipcMain.handle(
		'federation:comeHome',
		withIpcErrorLogging(opts('comeHome'), async (): Promise<ComeHomeReport> => {
			const report = await comeHome.run();
			// Every window reads why a moved agent's messages wait, not only the one that ran it.
			deps.safeSend?.(COME_HOME_REPORT_CHANNEL, report);
			return report;
		})
	);
	// The last report, for a window opened after the job ran. Null before the first run.
	ipcMain.handle(
		'federation:lastComeHomeReport',
		withIpcErrorLogging(
			opts('lastComeHomeReport'),
			async (): Promise<ComeHomeReport | null> => comeHome.lastReport()
		)
	);
	// Move Back from Host: the reverse of `federation:lift` (`maestro-cli unlift`).
	ipcMain.handle(
		'federation:unlift',
		withIpcErrorLogging(
			opts('unlift'),
			async (agentId: unknown, options?: unknown): Promise<DesktopReturnAnswer> => {
				const raw = (options && typeof options === 'object' ? options : {}) as Record<
					string,
					unknown
				>;
				return returnAgentFromDesktop(
					requireId(agentId, 'agent id'),
					{ offline: raw.offline === true, keepHostCopy: raw.keepHostCopy === true },
					liftDeps
				);
			}
		)
	);
	// Move to Host's setup step / Start Host: the same `setupRemoteHost()` as `maestro-cli remote-host install --start`.
	const setupDeps = buildDesktopSetupHostDeps({
		readSshRemotes: deps.readSshRemotes,
		service: getPeerMirrorService,
		resolveCliFile: resolveBundledCliPathSync,
		appVersion: () => app.getVersion(),
	});
	// Automatic Federation: with automatic moves on, keep hosts running, install where SSH agents
	// want one, and move SSH agents once every sanity check passes; off, it only reports. Same
	// setup and lift as the two ipc channels above. It runs only while hosted agents are on: built
	// when the setting turns on, stopped and forgotten when it turns off.
	const buildAuto = () =>
		new AutoFederationCoordinator({
			readRemotes: () => {
				const remotes = deps.readSshRemotes();
				return Array.isArray(remotes) ? (remotes as SshRemoteConfig[]) : [];
			},
			readAgents: () => {
				const sessions = deps.readSessions();
				return Array.isArray(sessions) ? (sessions as AgentRecord[]) : [];
			},
			isAutoMoveEnabled: () => deps.readAutoMove(),
			peers: () => getPeerMirrorService()?.peers() ?? [],
			setupHost: (remoteId, stillWanted) =>
				setupHostFromDesktop(remoteId, { stillWanted }, setupDeps),
			lift: (agentId, options) => liftAgentFromDesktop(agentId, options, liftDeps),
			isAgentBusy: (agent) => isAgentBusy(agent, deps.getProcessManager()),
			hostProviders: async (remoteId) => {
				const service = getPeerMirrorService();
				if (!service) return null;
				try {
					const listed = await service.hostClient(remoteId).client.providers.list();
					return listed.ok ? listed.value : null;
				} catch {
					return null;
				}
			},
			publish: (snapshot) => deps.safeSend?.(FEDERATION_AUTO_CHANNEL, snapshot),
			onError: (error, operation) => void captureException(error, { operation }),
		});
	let auto: AutoFederationCoordinator | null = null;
	followHostingSetting(deps.hosting, {
		start: () => {
			auto = buildAuto();
			setAutoFederation(auto);
			auto.start();
		},
		stop: () => {
			auto?.stop();
			auto = null;
			setAutoFederation(null);
			deps.safeSend?.(FEDERATION_AUTO_CHANNEL, autoFederationSnapshot());
		},
	});
	// A peer that connected or went down, or an edited agent, is worth a pass soon.
	onMirrorPush((push) => {
		if (push.event.type === 'peer.state') auto?.nudge();
	});
	// `dispatch <hosted agent> --notify-on-complete`: the host's turn events settle the callback,
	// as a local turn's process events do. Pushes only flow while the gated mirror runs.
	onMirrorPush((push) =>
		feedHostedTurnToDispatchCallbacks(
			push,
			() => arrayOfRecords(deps.readSessions()) as Array<{ id: string; liftedTo?: unknown }>,
			getDispatchCallbackRegistry(),
			push.event.type === 'turn'
				? getPeerMirrorService()
						?.peers()
						.find((peer) => peer.peerId === push.peerId)?.remoteId
				: undefined
		)
	);
	deps.watchSessions?.(() => auto?.nudge());
	ipcMain.handle(
		'federation:autoStatus',
		withIpcErrorLogging(
			opts('autoStatus'),
			async (): Promise<AutoFederationSnapshot> => autoFederationSnapshot()
		)
	);
	// With hosting off there is nothing to run: the answer is the idle snapshot, and nothing dials.
	ipcMain.handle(
		'federation:autoRun',
		withIpcErrorLogging(
			opts('autoRun'),
			async (): Promise<AutoFederationSnapshot> => runAutoFederationNow()
		)
	);
	ipcMain.handle(
		'federation:setupHost',
		withIpcErrorLogging(
			opts('setupHost'),
			async (remoteId: unknown, options?: unknown): Promise<DesktopSetupHostAnswer> =>
				setupHostFromDesktop(
					requireId(remoteId, 'SSH remote id'),
					readSetupOptions(options),
					setupDeps
				)
		)
	);
	// Edit Agent > SSH > Hosted agent: the same check as `maestro-cli remote-host status`. Reads
	// only; needs no peer mirror, so it answers with hosted agents off too.
	ipcMain.handle(
		'federation:hostStatus',
		withIpcErrorLogging(
			opts('hostStatus'),
			async (remoteId: unknown): Promise<DesktopHostStatusAnswer> =>
				hostStatusFromDesktop(requireId(remoteId, 'SSH remote id'), {
					readRemotes: () => {
						const remotes = deps.readSshRemotes();
						return Array.isArray(remotes) ? (remotes as SshRemoteConfig[]) : [];
					},
					service: getPeerMirrorService,
					localVersion: () => app.getVersion(),
				})
		)
	);
	// Settings > SSH Hosts Stop Host / Remove Host: the same `stopRemoteHost()` as
	// `maestro-cli remote-host stop` and `remote-host uninstall`. Needs no peer mirror.
	ipcMain.handle(
		'federation:stopHost',
		withIpcErrorLogging(
			opts('stopHost'),
			async (remoteId: unknown, options?: unknown): Promise<DesktopStopHostAnswer> =>
				stopHostFromDesktop(requireId(remoteId, 'SSH remote id'), readStopOptions(options), {
					readRemotes: () => {
						const remotes = deps.readSshRemotes();
						return Array.isArray(remotes) ? (remotes as SshRemoteConfig[]) : [];
					},
					service: getPeerMirrorService,
					writeRemotes: (remotes) => deps.writeSshRemotes?.(remotes),
				})
		)
	);
}

function readStopOptions(options: unknown): DesktopStopHostOptions {
	if (!options || typeof options !== 'object') return {};
	const { uninstall, force } = options as Record<string, unknown>;
	return { uninstall: uninstall === true, force: force === true };
}

function readSetupOptions(options: unknown): DesktopSetupHostOptions {
	if (!options || typeof options !== 'object') return {};
	const { restart, force } = options as Record<string, unknown>;
	return { restart: restart === true, force: force === true };
}
