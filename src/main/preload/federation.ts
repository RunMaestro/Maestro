/**
 * Preload API for the Federation peer mirror (`window.maestro.federation`).
 *
 * Mirrors the `federation:*` channels in `src/main/ipc/handlers/federation.ts`. A window reads
 * what the main-process service mirrors, follows its pushes, drives a mirrored agent with
 * `act()`, and lifts a local SSH agent onto its host with `lift()` (FED-SSH-06). What a window
 * reads here lives in memory only; the one local write is the lift pointer, which the window's own
 * `remote:updateSessionConfig` handler applies. Desktop-only: no `federation:` channel is on the
 * web-desktop allowlist.
 */

import { ipcRenderer } from 'electron';
import { subscribeIpc } from './ipc-helpers';
import type {
	MirroredPeerAddress,
	MirrorPeerSummary,
	MirrorPush,
} from '../../shared/maestro-lib/client/peer-mirror';
import type { PeerAgentAction } from '../../shared/maestro-lib/client/peer-actions';
import type { LogEntryRecord } from '../../shared/maestro-lib/store/transcript';
import type {
	DesktopLiftAnswer,
	DesktopLiftOptions,
	DesktopReturnAnswer,
} from '../federation/lift';
import type { DesktopSetupHostAnswer, DesktopSetupHostOptions } from '../federation/setup-host';
import type { ComeHomeReport } from '../../shared/federationComeHome';
import type { DesktopStopHostAnswer, DesktopStopHostOptions } from '../federation/stop-host';
import type { DesktopHostStatusAnswer } from '../federation/host-status';
import {
	FEDERATION_WINDOW_REQUEST_CHANNEL,
	type FederationWindowReply,
	type FederationWindowRequest,
} from '../../shared/federationCommands';
import type { AutoFederationSnapshot } from '../../shared/federationAuto';
import type { PeerHistoryPageQuery } from '../federation/peer-history';
import type { PaginatedResult } from '../../shared/history';
import type { HistoryEntry, HistoryEntryType } from '../../shared/types';
import type { HistoryGraphData } from '../utils/history-bucket-builder';
import type {
	PeerActionAnswer,
	PeerMirrorSnapshot,
	PeerReconnectResult,
	TranscriptReadOptions,
} from '../federation/peer-mirror-service';
import type { HostedTurnRequest, HostedTurnWait } from '../federation/hosted-turn-jobs';
import type { AgentCreateInput, ProviderInfo } from '../../shared/maestro-lib/client/types';
import type { AgentRecord } from '../../shared/maestro-lib/store/records';
import type { DiscoveryPairingState } from '../../shared/lite-discovery';
import type { LinkedStationRecord } from '../federation/stations-store';
import type { PairedStationConfig } from '../federation/paired-stations-store';

/** Creates the Federation API object for contextBridge exposure. */
export function createFederationApi() {
	return {
		/** `enabled` is false before boot starts the peer mirror. */
		status: (): Promise<{ enabled: boolean }> => ipcRenderer.invoke('federation:status'),
		/** Every mirrored peer, in stored order, with its connection and agent count. */
		peers: (): Promise<MirrorPeerSummary[]> => ipcRenderer.invoke('federation:peers'),
		/** Every peer with its agents and live turns, for a window that just loaded. */
		snapshot: (): Promise<PeerMirrorSnapshot> => ipcRenderer.invoke('federation:snapshot'),
		/** A tab's transcript as the host persisted it (newest 500 entries by default). */
		transcript: (
			peerId: MirroredPeerAddress,
			agentId: string,
			tabId: string,
			options?: TranscriptReadOptions
		): Promise<LogEntryRecord[]> =>
			ipcRenderer.invoke('federation:transcript', peerId, agentId, tabId, options ?? {}),
		/**
		 * One page of a mirrored agent's History, newest first, after the lookback and the type and
		 * host filters: the host's entries and the shared History of the agent's project.
		 */
		historyPage: (
			peerId: MirroredPeerAddress,
			agentId: string,
			query?: PeerHistoryPageQuery
		): Promise<PaginatedResult<HistoryEntry>> =>
			ipcRenderer.invoke('federation:historyPage', peerId, agentId, query ?? {}),
		/** The activity graph of a mirrored agent's History. */
		historyGraph: (
			peerId: MirroredPeerAddress,
			agentId: string,
			bucketCount: number,
			lookbackHours: number | null
		): Promise<HistoryGraphData> =>
			ipcRenderer.invoke('federation:historyGraph', peerId, agentId, bucketCount, lookbackHours),
		/** The page offset a bar of a mirrored agent's activity graph jumps to. */
		historyOffset: (
			peerId: MirroredPeerAddress,
			agentId: string,
			timestamp: number,
			lookbackHours: number | null,
			types?: HistoryEntryType[]
		): Promise<number> =>
			ipcRenderer.invoke(
				'federation:historyOffset',
				peerId,
				agentId,
				timestamp,
				lookbackHours,
				types
			),
		/** Delete one entry of a mirrored agent's History on its host. False: no such entry. */
		historyDelete: (
			peerId: MirroredPeerAddress,
			agentId: string,
			entryId: string
		): Promise<boolean> => ipcRenderer.invoke('federation:historyDelete', peerId, agentId, entryId),
		/** Mark one entry of a mirrored agent's History validated (or not) on its host. */
		historyUpdate: (
			peerId: MirroredPeerAddress,
			agentId: string,
			entryId: string,
			updates: { validated: boolean }
		): Promise<boolean> =>
			ipcRenderer.invoke('federation:historyUpdate', peerId, agentId, entryId, updates),
		/** Restart the forward or the client when down, then reload the peer's agents. */
		reconnect: (peerId: string): Promise<PeerReconnectResult> =>
			ipcRenderer.invoke('federation:reconnect', peerId),
		/**
		 * Drive a mirrored agent: send, Stop, new tab, rename or star a tab, change the agent's or a
		 * tab's settings. Never queued: a peer that is not connected answers `{ ok: false }` at once.
		 */
		act: (
			peerId: MirroredPeerAddress,
			agentId: string,
			action: PeerAgentAction
		): Promise<PeerActionAnswer> => ipcRenderer.invoke('federation:act', peerId, agentId, action),
		/**
		 * Run one turn of a hosted agent on its host for a feature this window keeps the record of
		 * (`services/hostedUnattendedTurn.ts`). `turnId` is the caller's own; a known one is joined.
		 */
		turnStart: (agentId: string, turnId: string, request: HostedTurnRequest): Promise<void> =>
			ipcRenderer.invoke('federation:turnStart', agentId, turnId, request),
		/** The turn's result, or `running` after a short wait: ask again. */
		turnWait: (turnId: string): Promise<HostedTurnWait> =>
			ipcRenderer.invoke('federation:turnWait', turnId),
		/** Stop the turn, on its host too. */
		turnCancel: (turnId: string): Promise<boolean> =>
			ipcRenderer.invoke('federation:turnCancel', turnId),
		/**
		 * Move to Host: lift a local SSH agent onto its remote's host (`maestro-cli lift`). With
		 * `dryRun` it answers the plan only; nothing moves.
		 */
		lift: (agentId: string, options?: DesktopLiftOptions): Promise<DesktopLiftAnswer> =>
			ipcRenderer.invoke('federation:lift', agentId, options ?? {}),
		/**
		 * Move Back from Host: make a hosted agent an SSH agent again, with the host's tabs merged in
		 * (`maestro-cli unlift`). `offline` restores from this machine's copy without the host.
		 */
		unlift: (
			agentId: string,
			options?: { offline?: boolean; keepHostCopy?: boolean }
		): Promise<DesktopReturnAnswer> =>
			ipcRenderer.invoke('federation:unlift', agentId, options ?? {}),
		/**
		 * Bring every agent an earlier release moved onto a host home (hosting off), one at a time,
		 * and answer what happened to each. Joins the run in flight; does nothing with hosting on.
		 */
		comeHome: (): Promise<ComeHomeReport> => ipcRenderer.invoke('federation:comeHome'),
		/** The last come-home report main has, or null before the first run. */
		lastComeHomeReport: (): Promise<ComeHomeReport | null> =>
			ipcRenderer.invoke('federation:lastComeHomeReport'),
		/** Fires with each come-home report, in every window. Returns the unsubscribe. */
		onComeHomeReport: (handler: (report: ComeHomeReport) => void): (() => void) =>
			subscribeIpc('federation:comeHomeReport', handler),
		/**
		 * Answer main's Federation questions for the CLI: the hosted agents' settings conflicts
		 * (`maestro-cli federation conflicts|resolve`) and the host agents the Left Bar shows or adds
		 * (`maestro-cli federation agents|add`). Only the main window registers. Returns the
		 * unsubscribe.
		 */
		onFederationWindowRequest: (
			handler: (
				request: FederationWindowRequest
			) => FederationWindowReply | Promise<FederationWindowReply>
		): (() => void) =>
			subscribeIpc(
				FEDERATION_WINDOW_REQUEST_CHANNEL,
				async (request: FederationWindowRequest, responseChannel: string) => {
					if (!responseChannel.startsWith(`${FEDERATION_WINDOW_REQUEST_CHANNEL}:response:`)) return;
					let reply: FederationWindowReply;
					try {
						reply = await handler(request);
					} catch (error) {
						reply = {
							success: false,
							error: error instanceof Error ? error.message : String(error),
						};
					}
					ipcRenderer.send(responseChannel, reply);
				}
			),
		/**
		 * Install this app's maestro-cli on an SSH remote (or upgrade an older one), start the host
		 * there, and reload the peer: Move to Host's setup step and Start Host. Takes minutes on a first install.
		 */
		setupHost: (
			remoteId: string,
			options?: DesktopSetupHostOptions
		): Promise<DesktopSetupHostAnswer> =>
			ipcRenderer.invoke('federation:setupHost', remoteId, options ?? {}),
		/**
		 * Edit Agent > SSH > Hosted agent: whether the SSH remote's Maestro is installed, running,
		 * and new enough for hosted agents. The same check as `maestro-cli remote-host status`.
		 */
		hostStatus: (remoteId: string): Promise<DesktopHostStatusAnswer> =>
			ipcRenderer.invoke('federation:hostStatus', remoteId),
		/**
		 * Settings > SSH Hosts Stop Host (and, with `uninstall`, Remove Host): disable the boot service
		 * and stop the host on an SSH remote, and for Remove Host take away Maestro's install there.
		 * The same `stopRemoteHost()` as `maestro-cli remote-host stop` / `uninstall`.
		 */
		stopHost: (
			remoteId: string,
			options?: DesktopStopHostOptions
		): Promise<DesktopStopHostAnswer> =>
			ipcRenderer.invoke('federation:stopHost', remoteId, options ?? {}),
		/** What automatic Federation did, waits on, or could not do, per remote and per agent. */
		autoStatus: (): Promise<AutoFederationSnapshot> => ipcRenderer.invoke('federation:autoStatus'),
		/** Run an automatic Federation pass now and answer what it left behind. */
		autoRun: (): Promise<AutoFederationSnapshot> => ipcRenderer.invoke('federation:autoRun'),
		/** Fires with a new snapshot whenever automatic Federation changes something. */
		onAuto: (handler: (snapshot: AutoFederationSnapshot) => void): (() => void) =>
			subscribeIpc('federation:auto', handler),
		/** Fires on every change to a mirrored peer. */
		onEvent: (handler: (payload: MirrorPush) => void): (() => void) =>
			subscribeIpc('federation:event', handler),
		/** Fires when the feature turns off: drop everything mirrored. */
		onReset: (handler: () => void): (() => void) =>
			subscribeIpc('federation:reset', () => handler()),
		/** Linked Federation stations persisted in the main process. */
		stations: (): Promise<LinkedStationRecord[]> => ipcRenderer.invoke('federation:stations'),
		/** Link a remote station to the Left Bar and return the updated list. */
		linkStation: (input: {
			remoteId: string;
			name: string;
			peerId?: string;
		}): Promise<LinkedStationRecord[]> => ipcRenderer.invoke('federation:linkStation', input),
		/** Unlink a remote station from the Left Bar and return the updated list. */
		unlinkStation: (remoteId: string): Promise<LinkedStationRecord[]> =>
			ipcRenderer.invoke('federation:unlinkStation', remoteId),
		/** Idempotent one-time migration of renderer localStorage station links. */
		migrateStations: (records: LinkedStationRecord[]): Promise<LinkedStationRecord[]> =>
			ipcRenderer.invoke('federation:migrateStations', records),
		/** Fires whenever the persisted linked stations list changes. */
		onStationsChanged: (handler: (links: LinkedStationRecord[]) => void): (() => void) =>
			subscribeIpc('federation:stationsChanged', handler),
		/** Create a new agent on a connected mirrored peer host. */
		createAgent: (
			peerId: MirroredPeerAddress,
			input: AgentCreateInput
		): Promise<{ ok: true; agent: AgentRecord } | { ok: false; error: string }> =>
			ipcRenderer.invoke('federation:createAgent', peerId, input),
		/** List providers reported by a connected mirrored peer host. */
		listProviders: (
			peerId: MirroredPeerAddress
		): Promise<{ ok: true; providers: ProviderInfo[] } | { ok: false; error: string }> =>
			ipcRenderer.invoke('federation:listProviders', peerId),
		/** List models for a provider on a connected mirrored peer host. */
		listModels: (
			peerId: MirroredPeerAddress,
			providerId: string,
			refresh?: boolean
		): Promise<{ ok: true; models: string[] } | { ok: false; error: string }> =>
			ipcRenderer.invoke('federation:listModels', peerId, providerId, refresh),
		/** Desktop-only: list all paired (zero-SSH) Federation stations. */
		listPairedStations: (): Promise<PairedStationConfig[]> =>
			ipcRenderer.invoke('federation:listPairedStations'),
		/** Desktop-only: remove a paired Federation station and unlink it if linked. */
		removePairedStation: (stationId: string): Promise<boolean> =>
			ipcRenderer.invoke('federation:removePairedStation', stationId),
		/** Desktop-only: read the current Federation discovery and pairing snapshot. */
		pairStatus: (): Promise<DiscoveryPairingState> => ipcRenderer.invoke('federation:pairStatus'),
		/** Desktop-only: start discovering pairable Maestro hosts over LAN / Tailscale. */
		pairStart: (config: { tailscale?: boolean; lan?: boolean }): Promise<DiscoveryPairingState> =>
			ipcRenderer.invoke('federation:pairStart', config),
		/** Desktop-only: stop active Federation host discovery. */
		pairStop: (): Promise<void> => ipcRenderer.invoke('federation:pairStop'),
		/** Desktop-only: import a host pairing invitation URL or JSON payload. */
		pairImport: (invitation: string): Promise<DiscoveryPairingState> =>
			ipcRenderer.invoke('federation:pairImport', invitation),
		/** Desktop-only: request pairing with a discovered host candidate. */
		pairRequest: (payload: {
			key: string;
			generation: number;
			name: string;
			silent?: boolean;
		}): Promise<DiscoveryPairingState> => ipcRenderer.invoke('federation:pairRequest', payload),
		/** Desktop-only: submit the pairing PIN displayed on the remote host. */
		pairSubmit: (pin: string): Promise<DiscoveryPairingState> =>
			ipcRenderer.invoke('federation:pairSubmit', pin),
		/** Desktop-only: cancel an in-progress Federation pairing request. */
		pairCancel: (): Promise<DiscoveryPairingState> => ipcRenderer.invoke('federation:pairCancel'),
		/** Desktop-only: fires whenever Federation discovery/pairing state updates. */
		onPairState: (handler: (state: DiscoveryPairingState) => void): (() => void) =>
			subscribeIpc('federation:pairState', handler),
	};
}

export type FederationApi = ReturnType<typeof createFederationApi>;
