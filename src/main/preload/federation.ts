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
		onComeHomeReport: (handler: (report: ComeHomeReport) => void): (() => void) => {
			const wrapped = (_event: Electron.IpcRendererEvent, report: ComeHomeReport) =>
				handler(report);
			ipcRenderer.on('federation:comeHomeReport', wrapped);
			return () => {
				ipcRenderer.removeListener('federation:comeHomeReport', wrapped);
			};
		},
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
		): (() => void) => {
			const listener = async (
				_event: Electron.IpcRendererEvent,
				request: FederationWindowRequest,
				responseChannel: string
			) => {
				if (!responseChannel.startsWith(`${FEDERATION_WINDOW_REQUEST_CHANNEL}:response:`)) return;
				let reply: FederationWindowReply;
				try {
					reply = await handler(request);
				} catch (error) {
					reply = { success: false, error: error instanceof Error ? error.message : String(error) };
				}
				ipcRenderer.send(responseChannel, reply);
			};
			ipcRenderer.on(FEDERATION_WINDOW_REQUEST_CHANNEL, listener);
			return () => ipcRenderer.removeListener(FEDERATION_WINDOW_REQUEST_CHANNEL, listener);
		},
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
		onAuto: (handler: (snapshot: AutoFederationSnapshot) => void): (() => void) => {
			const wrapped = (_event: Electron.IpcRendererEvent, snapshot: AutoFederationSnapshot) =>
				handler(snapshot);
			ipcRenderer.on('federation:auto', wrapped);
			return () => {
				ipcRenderer.removeListener('federation:auto', wrapped);
			};
		},
		/** Fires on every change to a mirrored peer. */
		onEvent: (handler: (payload: MirrorPush) => void): (() => void) => {
			const wrapped = (_event: Electron.IpcRendererEvent, payload: MirrorPush) => handler(payload);
			ipcRenderer.on('federation:event', wrapped);
			return () => {
				ipcRenderer.removeListener('federation:event', wrapped);
			};
		},
		/** Fires when the feature turns off: drop everything mirrored. */
		onReset: (handler: () => void): (() => void) => {
			const wrapped = () => handler();
			ipcRenderer.on('federation:reset', wrapped);
			return () => {
				ipcRenderer.removeListener('federation:reset', wrapped);
			};
		},
	};
}

export type FederationApi = ReturnType<typeof createFederationApi>;
