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
 * Web interface: remote-safe read, station link/unlink, and hosted-agent controls (`act`,
 * `snapshot`, `transcript`, `reconnect`, `stations`, `linkStation`, `unlinkStation`,
 * `createAgent`, `listProviders`, `listModels`, `turnStart`, `turnWait`, `turnCancel`, the History
 * reads and edits, and the `event` /
 * `reset` / `stationsChanged` pushes) are allowlisted in `bridgeDenyList.ts`. Pairing,
 * paired-station management, host lifecycle, and lift mutations stay desktop-only (marked via
 * `markDesktopOnlyChannel` and sender-verified).
 */

import * as os from 'os';
import { app, ipcMain } from 'electron';
import type { DesktopHostStatusAnswer } from '../../federation/host-status';
import {
	cancelHostedTurn,
	readHostedTurnRequest,
	startHostedTurn,
	waitForHostedTurn,
	type HostedTurnWait,
} from '../../federation/hosted-turn-jobs';
import { FEDERATION_NOT_RUNNING_MESSAGE } from '../../../shared/federationCommands';
import { withLocalHistoryOfHosted } from '../../../shared/history';
import type {
	MirroredPeerAddress,
	MirrorPeerSummary,
} from '../../../shared/maestro-lib/client/peer-mirror';
import type { AgentCreateInput, ProviderInfo } from '../../../shared/maestro-lib/client/types';
import type { DiscoveryPairingState } from '../../../shared/lite-discovery';
import type { LogEntryRecord } from '../../../shared/maestro-lib/store/transcript';
import type { PeerMirrorService } from '../../federation';
import type { FederationStationsStore, LinkedStationRecord } from '../../federation/stations-store';
import type {
	PairedStationConfig,
	PairedStationsStore,
} from '../../federation/paired-stations-store';
import {
	ensureSharedFederationPairingSession,
	removePairedStation,
	setSharedFederationPairingSession,
	setSharedFederationPairingSessionFactory,
	setSharedFederationSafeSend,
} from '../../federation/pairing-registry';
import type { FederationPairingSession } from '../../federation/pairing-session';
import type { DeviceCredentials } from '../../lite/device-credentials';
import { markDesktopOnlyChannel } from '../desktop-only-channels';
import { isBridgeInvokeEvent } from '../../web-server/handlers/bridgeHandlers';
import type { ComeHomeReport, ComeHomeRunner } from '../../federation/come-home';
import { COME_HOME_REPORT_CHANNEL } from '../../../shared/federationComeHome';
import type { AutoFederationSnapshot } from '../../../shared/federationAuto';
import {
	autoFederationSnapshot,
	FEDERATION_AUTO_CHANNEL,
	getPeerMirrorService,
	onMirrorPush,
	runAutoFederationNow,
	setAutoFederation,
} from '../../federation/auto-state';
import {
	AutoFederationCoordinator,
	autoFederationAgentInputs,
} from '../../federation/auto-federation';
import { followHostingSetting, type HostingSetting } from '../../federation/hosting-gate';
import type { AgentRecord } from '../../../shared/maestro-lib/store/records';
import type { SshRemoteConfig } from '../../../shared/types';
import { isAgentBusy } from '../../utils/agent-busy';
import { resolveBundledCliPathSync } from '../../maestro-cli-manager';
import { captureException } from '../../utils/sentry';
import type { SafeSendFn } from '../../utils/safe-send';
import { getHistoryManager } from '../../history-manager';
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
import {
	createHandlerOpts,
	requireDependency,
	withErrorLogging,
	withIpcErrorLogging,
} from '../../utils/ipcHandler';
import { setFederationWindow } from '../../federation/federation-window';
import {
	historyLookbackCutoff,
	isHistoryEntryType,
	type PaginatedResult,
} from '../../../shared/history';
import type { CueHistoryEntriesQuery, CueHistoryGroupsQuery } from '../../utils/cue-history-merge';
import type { HistoryEntry, HistoryEntryType } from '../../../shared/types';
import type { PeerHistoryPageQuery } from '../../federation/peer-history';
import type { HostedAutoRunSink } from '../../federation/hosted-autorun-feed';
import type { HostedTurnEndDeps, HostedTurnEndFeed } from '../../federation/hosted-turn-end';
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
	/**
	 * Call `onChange` when what `read` makes of the stored agents has changed, never for another
	 * write of them (`watchStoreValue()`). Returns the unsubscribe.
	 */
	watchAgents?(read: () => unknown, onChange: () => void): () => void;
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
	/** Returns this Maestro instance's own host ID so pairing refuses self-pairing. */
	getSelfInstanceId?(): string | undefined;
	/** Optional override for the linked stations store (defaults to singleton). */
	stationsStore?: FederationStationsStore;
	/** Optional override for the paired stations store (defaults to singleton). */
	pairedStationsStore?: PairedStationsStore;
	/** Optional override for the pairing session (tests). */
	pairingSession?: FederationPairingSession;
	/** Optional override for device credentials (tests / shared instance). */
	deviceCredentials?: DeviceCredentials;
	/**
	 * The web server, whose run record `maestro-cli auto-run-status` and browser clients read: a
	 * hosted agent's run is fed into it from the peer mirror (`feedHostedAutoRunToLiveState()`).
	 */
	getWebServer?(): { broadcastAutoRunState: HostedAutoRunSink } | null;
	/**
	 * What a hosted agent's finished turn does here (`hosted-turn-end.ts`): the Cue engine (null
	 * while Cue is off), and the Usage Dashboard's query recorder.
	 */
	getCueEngine?: HostedTurnEndDeps['cue'];
	recordQuery?: HostedTurnEndDeps['recordQuery'];
};

const LOG_CONTEXT = '[Federation]';
const FEDERATION_STATIONS_CHANGED_CHANNEL = 'federation:stationsChanged';
const FEDERATION_PAIR_STATE_CHANNEL = 'federation:pairState';

/** Desktop-only Federation pairing and paired-station channels. */
export const FEDERATION_DESKTOP_ONLY_CHANNELS = [
	'federation:listPairedStations',
	'federation:removePairedStation',
	'federation:pairStatus',
	'federation:pairStart',
	'federation:pairStop',
	'federation:pairImport',
	'federation:pairRequest',
	'federation:pairSubmit',
	'federation:pairCancel',
	FEDERATION_PAIR_STATE_CHANNEL,
] as const;

function assertDesktopOnlySender(event: unknown, channel: string): void {
	if (isBridgeInvokeEvent(event)) {
		throw new Error(`Channel "${channel}" is restricted to the Maestro desktop app.`);
	}
	if (!event || typeof event !== 'object') {
		throw new Error(`Channel "${channel}" is restricted to the Maestro desktop app.`);
	}
	const raw = event as { sender?: unknown; senderFrame?: unknown };
	if (!raw.sender || raw.senderFrame === null) {
		throw new Error(`Channel "${channel}" is restricted to the Maestro desktop app.`);
	}
}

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

	let loadedSetupHost: typeof import('../../federation/setup-host') | null = null;
	let setupDepsPromise: Promise<
		ReturnType<typeof import('../../federation/setup-host').buildDesktopSetupHostDeps>
	> | null = null;
	const ensureSetupDeps = () => {
		if (!setupDepsPromise) {
			setupDepsPromise = import('../../federation/setup-host')
				.then((mod) => {
					loadedSetupHost = mod;
					return mod.buildDesktopSetupHostDeps({
						readSshRemotes: deps.readSshRemotes,
						service: getPeerMirrorService,
						resolveCliFile: resolveBundledCliPathSync,
						appVersion: () => app.getVersion(),
					});
				})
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
	/** The local records hosted as `agentId` on `peer`, which the window names by label or remote. */
	const hostedRecords = async (peer: MirroredPeerAddress, agentId: string) => {
		const [service, { hostedCueScopeAgents }] = await Promise.all([
			requireService(),
			import('../../utils/cue-history-merge'),
		]);
		const known = service
			.peers()
			.find((summary) =>
				typeof peer === 'string' ? summary.peerId === peer : summary.remoteId === peer.remoteId
			);
		const peerId = typeof peer === 'string' ? peer : (known?.peerId ?? '');
		const records = arrayOfRecords(deps.readSessions());
		return hostedCueScopeAgents(records, peerId, agentId, known?.remoteId);
	};
	// A hosted agent's History: the host's entries, what this machine recorded for its local record
	// (all of it from before the move), and this machine's Cue runs of that record (a host serves no
	// Cue runs), merged before the page, graph, and bar jump.
	const hostedHistory = async (
		peerId: unknown,
		agentId: unknown,
		lookbackHours: number | null | undefined,
		groupCue?: boolean
	): Promise<HistoryEntry[]> => {
		const peer = readPeerAddress(peerId);
		const agent = requireId(agentId, 'agent id');
		const [hostEntries, records, { withHostedCueRuns }] = await Promise.all([
			(await requireService()).history(peer, agent),
			hostedRecords(peer, agent),
			import('../../utils/cue-history-merge'),
		]);
		const localEntries = await Promise.all(
			records.map((record) => getHistoryManager().getEntries(record.id))
		);
		const entries = withLocalHistoryOfHosted(hostEntries, localEntries.flat(), agent);
		const cutoff = historyLookbackCutoff(lookbackHours);
		return withHostedCueRuns(
			entries,
			{ entries: deps.getCueHistoryEntries, groups: deps.getCueHistoryGroups },
			records,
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
	// and `history:update` make on a local agent's History, made by its host and, for an entry from
	// before the move, on this machine. An entry in both places is edited in both: one left behind
	// would come back into the list.
	const editHostedHistory = async (
		peerId: unknown,
		agentId: unknown,
		onHost: (
			service: PeerMirrorService,
			peer: MirroredPeerAddress,
			agent: string
		) => Promise<boolean>,
		onLocal: (localId: string) => Promise<boolean>
	): Promise<boolean> => {
		const peer = readPeerAddress(peerId);
		const agent = requireId(agentId, 'agent id');
		const edited = [await onHost(await requireService(), peer, agent)];
		for (const { id } of await hostedRecords(peer, agent)) edited.push(await onLocal(id));
		return edited.includes(true);
	};
	ipcMain.handle(
		'federation:historyDelete',
		withIpcErrorLogging(
			opts('historyDelete'),
			async (peerId: unknown, agentId: unknown, entryId: unknown): Promise<boolean> => {
				const entry = requireId(entryId, 'entry id');
				return editHostedHistory(
					peerId,
					agentId,
					(service, peer, agent) => service.historyRemove(peer, agent, entry),
					(id) => getHistoryManager().deleteEntry(id, entry)
				);
			}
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
				const entry = requireId(entryId, 'entry id');
				return editHostedHistory(
					peerId,
					agentId,
					(service, peer, agent) => service.historyUpdate(peer, agent, entry, { validated }),
					(id) => getHistoryManager().updateEntry(id, entry, { validated })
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
	// One turn a window keeps the record of (the inline wizard), run on the agent's host. `turnId`
	// names it: `turnStart` answers at once, and `turnWait` is asked until it has the answer.
	ipcMain.handle(
		'federation:turnStart',
		withIpcErrorLogging(
			opts('turnStart'),
			async (agentId: unknown, turnId: unknown, request: unknown): Promise<void> =>
				startHostedTurn(
					requireId(agentId, 'agent id'),
					requireId(turnId, 'turn id'),
					readHostedTurnRequest(request),
					inlineImageList
				)
		)
	);
	ipcMain.handle(
		'federation:turnWait',
		withIpcErrorLogging(
			opts('turnWait'),
			async (turnId: unknown): Promise<HostedTurnWait> =>
				waitForHostedTurn(requireId(turnId, 'turn id'))
		)
	);
	ipcMain.handle(
		'federation:turnCancel',
		withIpcErrorLogging(
			opts('turnCancel'),
			async (turnId: unknown): Promise<boolean> => cancelHostedTurn(requireId(turnId, 'turn id'))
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
	let mirrorPushesWired = false;
	const wireMirrorPushesOnce = () => {
		if (mirrorPushesWired) return;
		mirrorPushesWired = true;
		// A peer that connected or went down, or an edited agent, is worth a pass soon.
		onMirrorPush((push) => {
			if (push.event.type === 'peer.state') auto?.nudge();
		});
		// `dispatch <hosted agent> --notify-on-complete`: the host's turn events settle the callback,
		// as a local turn's process events do. Pushes only flow while the gated mirror runs. The same
		// events stand in for the turn's exit: Cue `agent.completed` and the Usage Dashboard.
		let turnEndFeed: HostedTurnEndFeed | null = null;
		onMirrorPush((push) => {
			if (push.event.type !== 'turn') return;
			void Promise.all([
				loadFederation(),
				import('../../dispatch-callbacks'),
				import('../../dispatch-callbacks/hosted-turn-feed'),
				import('../../federation/hosted-turn-end'),
			])
				.then(async ([fed, dispatchMod, feedMod, turnEndMod]) => {
					const readAgents = () =>
						arrayOfRecords(deps.readSessions()) as Array<{ id: string; liftedTo?: unknown }>;
					const remoteId = fed
						.getPeerMirrorService()
						?.peers()
						.find((peer) => peer.peerId === push.peerId)?.remoteId;
					feedMod.feedHostedTurnToDispatchCallbacks(
						push,
						readAgents,
						dispatchMod.getDispatchCallbackRegistry(),
						remoteId
					);
					turnEndFeed ??= turnEndMod.createHostedTurnEndFeed({
						thisComputer: os.hostname(),
						readAgents,
						readLastSender: async (peer, agentId, tabId) =>
							turnEndMod.lastSenderIn(
								await fed.getPeerMirrorService()?.transcript(peer, agentId, tabId)
							),
						cue: () => deps.getCueEngine?.() ?? null,
						recordQuery: (event) => deps.recordQuery?.(event),
					});
					await turnEndFeed.take(push, remoteId);
				})
				.catch((error) => void captureException(error, { operation: 'federation:mirrorPush' }));
		});
		// A hosted agent's Auto Run: the host's frames go into the run record this desktop's CLI and
		// browser clients read, as a local run's frames do.
		onMirrorPush((push) => {
			if (push.event.type !== 'agent.autorun') return;
			const webServer = deps.getWebServer?.();
			if (!webServer) return;
			void Promise.all([loadFederation(), import('../../federation/hosted-autorun-feed')])
				.then(([fed, feedMod]) => {
					feedMod.feedHostedAutoRunToLiveState(
						push,
						() => arrayOfRecords(deps.readSessions()) as Array<{ id: string; liftedTo?: unknown }>,
						(sessionId, state) => webServer.broadcastAutoRunState(sessionId, state),
						fed
							.getPeerMirrorService()
							?.peers()
							.find((peer) => peer.peerId === push.peerId)?.remoteId
					);
				})
				.catch((error) => void captureException(error, { operation: 'federation:hostedAutoRun' }));
		});
	};

	const readStoredAgents = (): AgentRecord[] => {
		const sessions = deps.readSessions();
		return Array.isArray(sessions) ? (sessions as AgentRecord[]) : [];
	};
	let unwatchAgents: (() => void) | null = null;
	followHostingSetting(deps.hosting, {
		start: () => {
			wireMirrorPushesOnce();
			auto = new AutoFederationCoordinator({
				readRemotes: () => {
					const remotes = deps.readSshRemotes();
					return Array.isArray(remotes) ? (remotes as SshRemoteConfig[]) : [];
				},
				readAgents: readStoredAgents,
				isAutoMoveEnabled: () => deps.readAutoMove(),
				peers: () => getPeerMirrorService()?.peers() ?? [],
				setupHost: async (remoteId, stillWanted) => {
					const setupDeps = await ensureSetupDeps();
					const mod = loadedSetupHost ?? (await import('../../federation/setup-host'));
					return mod.setupHostFromDesktop(remoteId, { stillWanted }, setupDeps);
				},
				lift: async (agentId, options) => {
					const [{ liftAgentFromDesktop }, liftDeps] = await Promise.all([
						import('../../federation/lift'),
						ensureLiftDeps(),
					]);
					return liftAgentFromDesktop(agentId, options, liftDeps);
				},
				isAgentBusy: (agent) => isAgentBusy(agent, deps.getProcessManager()),
				hostProviders: async (remoteId) => {
					const fed = await loadFederation();
					const service = fed.getPeerMirrorService();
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
			setAutoFederation(auto);
			// Only while hosting is on: off, a write of the agents costs nothing here.
			unwatchAgents =
				deps.watchAgents?.(
					() => autoFederationAgentInputs(readStoredAgents()),
					() => auto?.nudge()
				) ?? null;
			if (deps.readAutoMove()) {
				void ensureSetupDeps().catch(() => {});
			}
			auto.start();
		},
		stop: () => {
			unwatchAgents?.();
			unwatchAgents = null;
			auto?.stop();
			auto = null;
			setAutoFederation(null);
			deps.safeSend?.(FEDERATION_AUTO_CHANNEL, autoFederationSnapshot());
		},
	});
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

	// -------------------------------------------------------------------------
	// Stations persistence (linked stations in Left Bar)
	// -------------------------------------------------------------------------
	const resolveStationsStore = async (): Promise<FederationStationsStore> =>
		deps.stationsStore ?? (await loadFederation()).getFederationStationsStore();

	const resolvePairedStationsStore = async (): Promise<PairedStationsStore> =>
		deps.pairedStationsStore ?? (await loadFederation()).getPairedStationsStore();

	ipcMain.handle(
		'federation:stations',
		withIpcErrorLogging(
			opts('stations'),
			async (): Promise<LinkedStationRecord[]> => (await resolveStationsStore()).list()
		)
	);
	ipcMain.handle(
		'federation:linkStation',
		withIpcErrorLogging(
			opts('linkStation'),
			async (input: unknown): Promise<LinkedStationRecord[]> => {
				if (!input || typeof input !== 'object' || Array.isArray(input)) {
					throw new Error('Missing linked station payload');
				}
				const raw = input as Record<string, unknown>;
				const remoteId = requireId(raw.remoteId, 'remote id');
				const name = typeof raw.name === 'string' && raw.name.trim() ? raw.name.trim() : remoteId;
				const peerId =
					typeof raw.peerId === 'string' && raw.peerId.trim() ? raw.peerId.trim() : undefined;
				const store = await resolveStationsStore();
				await store.link({ remoteId, name, ...(peerId ? { peerId } : {}) });
				const links = await store.list();
				deps.safeSend?.(FEDERATION_STATIONS_CHANGED_CHANNEL, links);
				return links;
			}
		)
	);
	ipcMain.handle(
		'federation:unlinkStation',
		withIpcErrorLogging(
			opts('unlinkStation'),
			async (remoteId: unknown): Promise<LinkedStationRecord[]> => {
				const id = requireId(remoteId, 'remote id');
				const store = await resolveStationsStore();
				await store.unlink(id);
				const links = await store.list();
				deps.safeSend?.(FEDERATION_STATIONS_CHANGED_CHANNEL, links);
				return links;
			}
		)
	);
	ipcMain.handle(
		'federation:migrateStations',
		withIpcErrorLogging(
			opts('migrateStations'),
			async (records: unknown): Promise<LinkedStationRecord[]> => {
				const list = Array.isArray(records) ? (records as LinkedStationRecord[]) : [];
				const store = await resolveStationsStore();
				const beforeIds = new Set((await store.list()).map((item) => item.remoteId));
				const after = await store.migrateFromRenderer(list);
				const changed = after.some((item) => !beforeIds.has(item.remoteId));
				if (changed) {
					deps.safeSend?.(FEDERATION_STATIONS_CHANGED_CHANNEL, after);
				}
				return after;
			}
		)
	);

	// -------------------------------------------------------------------------
	// Remote agent creation, providers, and models
	// -------------------------------------------------------------------------
	ipcMain.handle(
		'federation:createAgent',
		withIpcErrorLogging(
			opts('createAgent'),
			async (
				peerId: unknown,
				input: unknown
			): Promise<{ ok: true; agent: AgentRecord } | { ok: false; error: string }> => {
				const service = (await loadFederation()).getPeerMirrorService();
				if (!service) return { ok: false, error: FEDERATION_NOT_RUNNING_MESSAGE };
				if (!input || typeof input !== 'object' || Array.isArray(input)) {
					return { ok: false, error: 'Missing agent creation input.' };
				}
				return service.createAgent(readPeerAddress(peerId), input as AgentCreateInput);
			}
		)
	);
	ipcMain.handle(
		'federation:listProviders',
		withIpcErrorLogging(
			opts('listProviders'),
			async (
				peerId: unknown
			): Promise<{ ok: true; providers: ProviderInfo[] } | { ok: false; error: string }> => {
				const service = (await loadFederation()).getPeerMirrorService();
				if (!service) return { ok: false, error: FEDERATION_NOT_RUNNING_MESSAGE };
				return service.listProviders(readPeerAddress(peerId));
			}
		)
	);
	ipcMain.handle(
		'federation:listModels',
		withIpcErrorLogging(
			opts('listModels'),
			async (
				peerId: unknown,
				providerId: unknown,
				refresh?: unknown
			): Promise<{ ok: true; models: string[] } | { ok: false; error: string }> => {
				const service = (await loadFederation()).getPeerMirrorService();
				if (!service) return { ok: false, error: FEDERATION_NOT_RUNNING_MESSAGE };
				return service.listModels(
					readPeerAddress(peerId),
					requireId(providerId, 'provider id'),
					refresh === true
				);
			}
		)
	);

	// -------------------------------------------------------------------------
	// Desktop-only zero-SSH pairing and paired station management (P0.7)
	// -------------------------------------------------------------------------
	markDesktopOnlyChannel(FEDERATION_PAIR_STATE_CHANNEL);

	setSharedFederationSafeSend(deps.safeSend ?? null);
	if (deps.pairingSession) {
		setSharedFederationPairingSession(deps.pairingSession);
		setSharedFederationPairingSessionFactory(null);
	} else {
		setSharedFederationPairingSession(null);
		setSharedFederationPairingSessionFactory(async () => {
			const [mod, pairedStationsStore, stationsStore] = await Promise.all([
				import('../../federation/pairing-session'),
				resolvePairedStationsStore(),
				resolveStationsStore(),
			]);
			const session = new mod.FederationPairingSession({
				pairedStationsStore,
				stationsStore,
				credentials: deps.deviceCredentials ?? mod.getFederationDeviceCredentials(),
				selfInstanceId: deps.getSelfInstanceId,
				safeSend: deps.safeSend,
				reconcilePeerMirror: (stationId) => {
					const service = getPeerMirrorService();
					if (stationId) service?.reconnectPairedStation(stationId);
					else service?.reconcile();
				},
			});
			if (typeof app?.once === 'function') {
				app.once('will-quit', () => {
					session.close();
				});
			}
			return session;
		});
	}

	const ensurePairingSession = (): Promise<FederationPairingSession> => {
		if (deps.pairingSession) return Promise.resolve(deps.pairingSession);
		return ensureSharedFederationPairingSession();
	};

	const handleDesktopOnly = <TArgs extends unknown[], TResult>(
		channel: string,
		operation: string,
		handler: (...args: TArgs) => Promise<TResult>
	): void => {
		markDesktopOnlyChannel(channel);
		const wrapped = withErrorLogging(opts(operation), handler);
		ipcMain.handle(channel, async (event, ...args: unknown[]) => {
			assertDesktopOnlySender(event, channel);
			return wrapped(...(args as TArgs));
		});
	};

	handleDesktopOnly(
		'federation:listPairedStations',
		'listPairedStations',
		async (): Promise<PairedStationConfig[]> => (await resolvePairedStationsStore()).list()
	);

	handleDesktopOnly(
		'federation:removePairedStation',
		'removePairedStation',
		async (stationId: unknown): Promise<boolean> => {
			const id = requireId(stationId, 'station id');
			const [pairedStationsStore, stationsStore] = await Promise.all([
				resolvePairedStationsStore(),
				resolveStationsStore(),
			]);
			return removePairedStation(id, {
				pairedStationsStore,
				stationsStore,
				deviceCredentials: deps.deviceCredentials,
				safeSend: deps.safeSend,
			});
		}
	);

	handleDesktopOnly(
		'federation:pairStatus',
		'pairStatus',
		async (): Promise<DiscoveryPairingState> => (await ensurePairingSession()).status()
	);

	const activeDiscoverySenders = new Set<number>();
	const trackDiscoverySender = (sender: Electron.WebContents | undefined): void => {
		if (!sender || typeof sender.id !== 'number') return;
		if (activeDiscoverySenders.has(sender.id)) return;
		activeDiscoverySenders.add(sender.id);
		if (typeof sender.once === 'function') {
			sender.once('destroyed', () => {
				if (!activeDiscoverySenders.delete(sender.id)) return;
				if (activeDiscoverySenders.size === 0) {
					void ensurePairingSession()
						.then((session) => session.stop())
						.catch(() => undefined);
				}
			});
		}
	};

	markDesktopOnlyChannel('federation:pairStart');
	const wrappedPairStart = withErrorLogging(
		opts('pairStart'),
		async (
			sender: Electron.WebContents | undefined,
			config: unknown
		): Promise<DiscoveryPairingState> => {
			const raw =
				config !== undefined &&
				config !== null &&
				typeof config === 'object' &&
				!Array.isArray(config)
					? (config as Record<string, unknown>)
					: {};
			if (raw.tailscale !== undefined && typeof raw.tailscale !== 'boolean') {
				throw new Error('tailscale discovery option must be a boolean');
			}
			if (raw.lan !== undefined && typeof raw.lan !== 'boolean') {
				throw new Error('lan discovery option must be a boolean');
			}
			trackDiscoverySender(sender);
			return (await ensurePairingSession()).start({
				...(raw.tailscale !== undefined ? { tailscale: raw.tailscale } : {}),
				...(raw.lan !== undefined ? { lan: raw.lan } : {}),
			});
		}
	);
	ipcMain.handle('federation:pairStart', async (event, config: unknown) => {
		assertDesktopOnlySender(event, 'federation:pairStart');
		return wrappedPairStart(event.sender, config);
	});

	markDesktopOnlyChannel('federation:pairStop');
	const wrappedPairStop = withErrorLogging(
		opts('pairStop'),
		async (sender: Electron.WebContents | undefined): Promise<void> => {
			if (sender && typeof sender.id === 'number') {
				activeDiscoverySenders.delete(sender.id);
				if (activeDiscoverySenders.size > 0) return;
			}
			await (await ensurePairingSession()).stop();
		}
	);
	ipcMain.handle('federation:pairStop', async (event) => {
		assertDesktopOnlySender(event, 'federation:pairStop');
		return wrappedPairStop(event.sender);
	});

	handleDesktopOnly(
		'federation:pairImport',
		'pairImport',
		async (invitation: unknown): Promise<DiscoveryPairingState> => {
			if (typeof invitation !== 'string' || !invitation.trim()) {
				throw new Error('Host invitation required');
			}
			return (await ensurePairingSession()).importInvitation(invitation);
		}
	);

	handleDesktopOnly(
		'federation:pairRequest',
		'pairRequest',
		async (payload: unknown): Promise<DiscoveryPairingState> => {
			if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
				throw new Error('Pairing request payload required');
			}
			const raw = payload as Record<string, unknown>;
			const key = requireId(raw.key, 'candidate key');
			if (typeof raw.generation !== 'number' || !Number.isInteger(raw.generation)) {
				throw new Error('Missing discovery generation');
			}
			const name = typeof raw.name === 'string' ? raw.name : '';
			return (await ensurePairingSession()).request({
				key,
				generation: raw.generation,
				name,
				...(raw.silent === true ? { silent: true } : {}),
			});
		}
	);

	handleDesktopOnly(
		'federation:pairSubmit',
		'pairSubmit',
		async (pin: unknown): Promise<DiscoveryPairingState> => {
			if (typeof pin !== 'string' || !pin.trim()) {
				throw new Error('PIN required');
			}
			return (await ensurePairingSession()).submit(pin);
		}
	);

	handleDesktopOnly(
		'federation:pairCancel',
		'pairCancel',
		async (): Promise<DiscoveryPairingState> => (await ensurePairingSession()).cancel()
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
