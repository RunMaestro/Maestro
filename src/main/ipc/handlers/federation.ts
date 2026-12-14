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
import type { DesktopHostStatusAnswer } from '../../federation/host-status';
import { FEDERATION_NOT_RUNNING_MESSAGE } from '../../../shared/federationCommands';
import type {
	MirroredPeerAddress,
	MirrorPeerSummary,
} from '../../../shared/maestro-lib/client/peer-mirror';
import type { LogEntryRecord } from '../../../shared/maestro-lib/store/transcript';
import type { PeerMirrorService } from '../../federation';
import type { AutoFederationCoordinator } from '../../federation/auto-federation';
import type { ComeHomeReport, ComeHomeRunner } from '../../federation/come-home';
import { COME_HOME_REPORT_CHANNEL } from '../../../shared/federationComeHome';
import type { AutoFederationSnapshot } from '../../../shared/federationAuto';
import { followHostingSetting, type HostingSetting } from '../../federation/hosting-gate';
import type { AgentRecord } from '../../../shared/maestro-lib/store/records';
import type { SshRemoteConfig } from '../../../shared/types';
import { isAgentBusy } from '../../utils/agent-busy';
import { captureException } from '../../utils/sentry';
import type { SafeSendFn } from '../../utils/safe-send';
import type { DesktopSetupHostAnswer, DesktopSetupHostOptions } from '../../federation/setup-host';
import type { DesktopStopHostAnswer, DesktopStopHostOptions } from '../../federation/stop-host';
import { parsePeerAgentAction } from '../../../shared/maestro-lib/client/peer-actions';
import type {
	PeerActionAnswer,
	PeerMirrorSnapshot,
	PeerReconnectResult,
	TranscriptReadOptions,
} from '../../federation/peer-mirror-service';
import type {
	DesktopLiftAnswer,
	DesktopLiftDeps,
	DesktopReturnAnswer,
	DesktopLiftOptions,
	DesktopLiftRuntime,
} from '../../federation/lift';
import { createHandlerOpts, requireDependency, withIpcErrorLogging } from '../../utils/ipcHandler';
import { setFederationWindow } from '../../federation/federation-window';
import {
	historyLookbackCutoff,
	isHistoryEntryType,
	type PaginatedResult,
} from '../../../shared/history';
import type { CueHistoryEntriesQuery, CueHistoryGroupsQuery } from '../../utils/cue-history-merge';
import type { HistoryEntry, HistoryEntryType } from '../../../shared/types';
import type { PeerHistoryPageQuery } from '../../federation/peer-history';
import type { HistoryGraphData } from '../../utils/history-bucket-builder';

type FederationModule = typeof import('../../federation');
let federationPromise: Promise<FederationModule> | null = null;
function loadFederation(): Promise<FederationModule> {
	if (!federationPromise) {
		federationPromise = import('../../federation').catch((err) => {
			federationPromise = null;
			throw err;
		});
	}
	return federationPromise;
}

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
	if (list.length === 0) return [];
	const { resolveToDataUrl } = await import('../../storage/session-image-store');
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

const opts = createHandlerOpts(LOG_CONTEXT);

const requireService = async (): Promise<PeerMirrorService> => {
	const { getPeerMirrorService } = await loadFederation();
	return requireDependency(getPeerMirrorService, 'Federation', FEDERATION_NOT_RUNNING_MESSAGE);
};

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
	let liftDepsPromise: Promise<DesktopLiftDeps> | null = null;
	const ensureLiftDeps = (): Promise<DesktopLiftDeps> => {
		if (!liftDepsPromise) {
			liftDepsPromise = Promise.all([loadFederation(), import('../../federation/lift')])
				.then(([{ getPeerMirrorService }, { buildDesktopLiftDeps }]) =>
					buildDesktopLiftDeps({ ...deps, service: getPeerMirrorService })
				)
				.catch((err) => {
					liftDepsPromise = null;
					throw err;
				});
		}
		return liftDepsPromise;
	};

	let setupDepsPromise: Promise<
		ReturnType<typeof import('../../federation/setup-host').buildDesktopSetupHostDeps>
	> | null = null;
	const ensureSetupDeps = () => {
		if (!setupDepsPromise) {
			setupDepsPromise = Promise.all([
				loadFederation(),
				import('../../federation/setup-host'),
				import('../../maestro-cli-manager'),
			])
				.then(
					([
						{ getPeerMirrorService },
						{ buildDesktopSetupHostDeps },
						{ resolveBundledCliPathSync },
					]) =>
						buildDesktopSetupHostDeps({
							readSshRemotes: deps.readSshRemotes,
							service: getPeerMirrorService,
							resolveCliFile: resolveBundledCliPathSync,
							appVersion: () => app.getVersion(),
						})
				)
				.catch((err) => {
					setupDepsPromise = null;
					throw err;
				});
		}
		return setupDepsPromise;
	};

	let comeHomeRunner: ComeHomeRunner | null = null;
	let comeHomePromise: Promise<ComeHomeRunner> | null = null;
	const ensureComeHome = (): Promise<ComeHomeRunner> => {
		if (comeHomeRunner) return Promise.resolve(comeHomeRunner);
		if (!comeHomePromise) {
			comeHomePromise = Promise.all([
				loadFederation(),
				import('../../federation/lift'),
				import('../../federation/come-home'),
				ensureLiftDeps(),
			])
				.then(
					([
						{ setComeHomeRunner },
						{ holdHostConnections, returnAgentFromDesktop },
						{ createComeHomeRunner },
						liftDeps,
					]) => {
						// Every moved agent comes home (hosting off): the window calls this once its agent list is
						// loaded, because each restore is written by that window. One run at a time. Starts no
						// mirror and no coordinator: it opens its own connection per remote, held while it polls a turn
						// running on the host, and released when it is done with that remote's agent.
						const comeHomeConnections = holdHostConnections(async (remoteId, peer) => {
							if (!liftDeps.connectHost) throw new Error(FEDERATION_NOT_RUNNING_MESSAGE);
							return liftDeps.connectHost(remoteId, peer);
						});
						const comeHomeLiftDeps = { ...liftDeps, connectHost: comeHomeConnections.connectHost };
						const runner = createComeHomeRunner({
							readAgents: liftDeps.readAgents,
							readRemotes: liftDeps.readRemotes,
							hostingEnabled: () => deps.hosting.isOn(),
							returnAgent: (agentId, options) =>
								returnAgentFromDesktop(agentId, options, comeHomeLiftDeps),
							releaseConnection: comeHomeConnections.release,
							sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
							now: () => Date.now(),
						});
						comeHomeRunner = runner;
						setComeHomeRunner(runner);
						return runner;
					}
				)
				.catch((err) => {
					comeHomePromise = null;
					throw err;
				});
		}
		return comeHomePromise;
	};

	// `maestro-cli federation conflicts|resolve` reach the settings sync through this window.
	setFederationWindow(deps.getMainWindow);
	ipcMain.handle(
		'federation:status',
		withIpcErrorLogging(
			opts('status'),
			async (): Promise<{ enabled: boolean }> => ({
				enabled: (await loadFederation()).getPeerMirrorService() !== null,
			})
		)
	);
	ipcMain.handle(
		'federation:peers',
		withIpcErrorLogging(
			opts('peers'),
			async (): Promise<MirrorPeerSummary[]> =>
				(await loadFederation()).getPeerMirrorService()?.peers() ?? []
		)
	);
	ipcMain.handle(
		'federation:snapshot',
		withIpcErrorLogging(
			opts('snapshot'),
			async (): Promise<PeerMirrorSnapshot> =>
				(await loadFederation()).getPeerMirrorService()?.snapshot() ?? { peers: [] }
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
				(await requireService()).transcript(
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
		const [entries, { hostedCueScopeAgents, withHostedCueRuns }] = await Promise.all([
			(await requireService()).history(peer, agent),
			import('../../utils/cue-history-merge'),
		]);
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
				const [entries, { pagePeerHistory }] = await Promise.all([
					hostedHistory(peerId, agentId, read.lookbackHours, read.groupCue),
					import('../../federation/peer-history'),
				]);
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
				const [entries, { peerHistoryGraph }] = await Promise.all([
					hostedHistory(peerId, agentId, lookback),
					import('../../federation/peer-history'),
				]);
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
				const [entries, { peerHistoryOffset }] = await Promise.all([
					hostedHistory(peerId, agentId, lookback),
					import('../../federation/peer-history'),
				]);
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
				(await requireService()).historyRemove(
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
				return (await requireService()).historyUpdate(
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
				const service = (await loadFederation()).getPeerMirrorService();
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
				const service = (await loadFederation()).getPeerMirrorService();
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
			async (agentId: unknown, options?: unknown): Promise<DesktopLiftAnswer> => {
				const [{ liftAgentFromDesktop }, liftDeps] = await Promise.all([
					import('../../federation/lift'),
					ensureLiftDeps(),
				]);
				return liftAgentFromDesktop(
					requireId(agentId, 'agent id'),
					readLiftOptions(options),
					liftDeps
				);
			}
		)
	);
	ipcMain.handle(
		'federation:comeHome',
		withIpcErrorLogging(opts('comeHome'), async (): Promise<ComeHomeReport> => {
			const comeHome = await ensureComeHome();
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
			async (): Promise<ComeHomeReport | null> => comeHomeRunner?.lastReport() ?? null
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
				const [{ returnAgentFromDesktop }, liftDeps] = await Promise.all([
					import('../../federation/lift'),
					ensureLiftDeps(),
				]);
				return returnAgentFromDesktop(
					requireId(agentId, 'agent id'),
					{ offline: raw.offline === true, keepHostCopy: raw.keepHostCopy === true },
					liftDeps
				);
			}
		)
	);
	// Automatic Federation: with automatic moves on, keep hosts running, install where SSH agents
	// want one, and move SSH agents once every sanity check passes; off, it only reports. Same
	// setup and lift as the two ipc channels above. It runs only while hosted agents are on: built
	// lazily when the setting turns on, stopped and forgotten when it turns off.
	let auto: AutoFederationCoordinator | null = null;
	let autoReadyPromise: Promise<void> | null = null;
	let autoGeneration = 0;
	let mirrorPushesWired = false;
	const wireMirrorPushesOnce = (
		fed: FederationModule,
		dispatchMod: typeof import('../../dispatch-callbacks'),
		feedMod: typeof import('../../dispatch-callbacks/hosted-turn-feed')
	) => {
		if (mirrorPushesWired) return;
		mirrorPushesWired = true;
		// A peer that connected or went down, or an edited agent, is worth a pass soon.
		fed.onMirrorPush((push) => {
			if (push.event.type === 'peer.state') auto?.nudge();
		});
		// `dispatch <hosted agent> --notify-on-complete`: the host's turn events settle the callback,
		// as a local turn's process events do. Pushes only flow while the gated mirror runs.
		fed.onMirrorPush((push) =>
			feedMod.feedHostedTurnToDispatchCallbacks(
				push,
				() => arrayOfRecords(deps.readSessions()) as Array<{ id: string; liftedTo?: unknown }>,
				dispatchMod.getDispatchCallbackRegistry(),
				push.event.type === 'turn'
					? fed
							.getPeerMirrorService()
							?.peers()
							.find((peer) => peer.peerId === push.peerId)?.remoteId
					: undefined
			)
		);
	};

	followHostingSetting(deps.hosting, {
		start: () => {
			const gen = ++autoGeneration;
			autoReadyPromise = Promise.all([
				loadFederation(),
				import('../../federation/auto-federation'),
				import('../../federation/setup-host'),
				import('../../federation/lift'),
				import('../../dispatch-callbacks'),
				import('../../dispatch-callbacks/hosted-turn-feed'),
				ensureSetupDeps(),
				ensureLiftDeps(),
			])
				.then(
					([
						fed,
						{ AutoFederationCoordinator },
						{ setupHostFromDesktop },
						{ liftAgentFromDesktop },
						dispatchMod,
						feedMod,
						setupDeps,
						liftDeps,
					]) => {
						if (gen !== autoGeneration) return;
						wireMirrorPushesOnce(fed, dispatchMod, feedMod);
						auto = new AutoFederationCoordinator({
							readRemotes: () => {
								const remotes = deps.readSshRemotes();
								return Array.isArray(remotes) ? (remotes as SshRemoteConfig[]) : [];
							},
							readAgents: () => {
								const sessions = deps.readSessions();
								return Array.isArray(sessions) ? (sessions as AgentRecord[]) : [];
							},
							isAutoMoveEnabled: () => deps.readAutoMove(),
							peers: () => fed.getPeerMirrorService()?.peers() ?? [],
							setupHost: (remoteId, stillWanted) =>
								setupHostFromDesktop(remoteId, { stillWanted }, setupDeps),
							lift: (agentId, options) => liftAgentFromDesktop(agentId, options, liftDeps),
							isAgentBusy: (agent) => isAgentBusy(agent, deps.getProcessManager()),
							hostProviders: async (remoteId) => {
								const service = fed.getPeerMirrorService();
								if (!service) return null;
								try {
									const listed = await service.hostClient(remoteId).client.providers.list();
									return listed.ok ? listed.value : null;
								} catch {
									return null;
								}
							},
							publish: (snapshot) => deps.safeSend?.(fed.FEDERATION_AUTO_CHANNEL, snapshot),
							onError: (error, operation) => void captureException(error, { operation }),
						});
						fed.setAutoFederation(auto);
						auto.start();
					}
				)
				.catch((error) => {
					void captureException(error, { operation: 'federation:startAuto' });
				});
		},
		stop: () => {
			autoGeneration++;
			autoReadyPromise = null;
			auto?.stop();
			auto = null;
			if (federationPromise) {
				void federationPromise.then((fed) => {
					fed.setAutoFederation(null);
					deps.safeSend?.(fed.FEDERATION_AUTO_CHANNEL, fed.autoFederationSnapshot());
				});
			}
		},
	});
	deps.watchSessions?.(() => auto?.nudge());
	ipcMain.handle(
		'federation:autoStatus',
		withIpcErrorLogging(opts('autoStatus'), async (): Promise<AutoFederationSnapshot> => {
			if (autoReadyPromise) await autoReadyPromise;
			return (await loadFederation()).autoFederationSnapshot();
		})
	);
	// With hosting off there is nothing to run: the answer is the idle snapshot, and nothing dials.
	ipcMain.handle(
		'federation:autoRun',
		withIpcErrorLogging(opts('autoRun'), async (): Promise<AutoFederationSnapshot> => {
			if (autoReadyPromise) await autoReadyPromise;
			return (await loadFederation()).runAutoFederationNow();
		})
	);
	ipcMain.handle(
		'federation:setupHost',
		withIpcErrorLogging(
			opts('setupHost'),
			async (remoteId: unknown, options?: unknown): Promise<DesktopSetupHostAnswer> => {
				const [{ setupHostFromDesktop }, setupDeps] = await Promise.all([
					import('../../federation/setup-host'),
					ensureSetupDeps(),
				]);
				return setupHostFromDesktop(
					requireId(remoteId, 'SSH remote id'),
					readSetupOptions(options),
					setupDeps
				);
			}
		)
	);
	// Edit Agent > SSH > Hosted agent: the same check as `maestro-cli remote-host status`. Reads
	// only; needs no peer mirror, so it answers with hosted agents off too.
	ipcMain.handle(
		'federation:hostStatus',
		withIpcErrorLogging(
			opts('hostStatus'),
			async (remoteId: unknown): Promise<DesktopHostStatusAnswer> => {
				const [{ getPeerMirrorService }, { hostStatusFromDesktop }] = await Promise.all([
					loadFederation(),
					import('../../federation/host-status'),
				]);
				return hostStatusFromDesktop(requireId(remoteId, 'SSH remote id'), {
					readRemotes: () => {
						const remotes = deps.readSshRemotes();
						return Array.isArray(remotes) ? (remotes as SshRemoteConfig[]) : [];
					},
					service: getPeerMirrorService,
					localVersion: () => app.getVersion(),
				});
			}
		)
	);
	// Settings > SSH Hosts Stop Host / Remove Host: the same `stopRemoteHost()` as
	// `maestro-cli remote-host stop` and `remote-host uninstall`. Needs no peer mirror.
	ipcMain.handle(
		'federation:stopHost',
		withIpcErrorLogging(
			opts('stopHost'),
			async (remoteId: unknown, options?: unknown): Promise<DesktopStopHostAnswer> => {
				const [{ getPeerMirrorService }, { stopHostFromDesktop }] = await Promise.all([
					loadFederation(),
					import('../../federation/stop-host'),
				]);
				return stopHostFromDesktop(requireId(remoteId, 'SSH remote id'), readStopOptions(options), {
					readRemotes: () => {
						const remotes = deps.readSshRemotes();
						return Array.isArray(remotes) ? (remotes as SshRemoteConfig[]) : [];
					},
					service: getPeerMirrorService,
					writeRemotes: (remotes) => deps.writeSshRemotes?.(remotes),
				});
			}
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
