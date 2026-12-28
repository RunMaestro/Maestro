/**
 * Preload API for settings and persistence
 *
 * Provides the window.maestro.settings, sessions, and groups namespaces for:
 * - Application settings persistence
 * - Session list persistence
 * - Group list persistence
 */

import { ipcRenderer } from 'electron';
import { subscribeIpc } from './ipc-helpers';
import type { AgentEnvVarChange, AgentEnvVarEntry } from '../../shared/agentEnvVarEdit';
import type { Group, ToolType } from '../../shared/types';
import type { MediaToolStatus } from '../../shared/plugins/media-tools';
import type { SessionTranscriptPatch } from '../../shared/sessionTranscript';
import type { ParkableRow } from '../../shared/parkedTranscript';
import type {
	ParkTranscriptResult,
	ParkedTranscriptReadResult,
} from '../storage/parked-transcript-store';

/**
 * Stored session data for persistence.
 * This is a subset of the full renderer Session type - we use Record<string, unknown>
 * because the preload is just a pass-through bridge and the actual type validation
 * happens at the renderer and main process boundaries.
 */
type StoredSession = Record<string, unknown>;

/**
 * Creates the settings API object for preload exposure
 */
export function createSettingsApi() {
	return {
		get: (key: string) => ipcRenderer.invoke('settings:get', key),
		set: (key: string, value: unknown) => ipcRenderer.invoke('settings:set', key, value),
		getAll: () => ipcRenderer.invoke('settings:getAll'),
		/** Add to the hands-on time counter on disk; resolves to the new total. */
		addTotalActiveTimeMs: (deltaMs: number): Promise<number> =>
			ipcRenderer.invoke('settings:addTotalActiveTimeMs', deltaMs),
		markDidYouKnowTipSeen: (id: string): Promise<string[]> =>
			ipcRenderer.invoke('settings:markDidYouKnowTipSeen', id),
		/** Read-only host diagnostic; does not execute media tools or require a plugin grant. */
		getMediaStatus: (): Promise<MediaToolStatus> => ipcRenderer.invoke('settings:mediaStatus'),
		/** Listen for external settings file changes (e.g., from maestro-cli or peer windows) */
		onExternalChange: (handler: (change?: { key: string; value: unknown }) => void) =>
			subscribeIpc('settings:externalChange', (change?: { key: string; value: unknown }) =>
				handler(change)
			),
	};
}

/**
 * Creates the sessions persistence API object for preload exposure
 */
export function createSessionsApi() {
	return {
		getAll: () => ipcRenderer.invoke('sessions:getAll'),
		getBootstrap: () => ipcRenderer.invoke('sessions:getBootstrap'),
		getDeferredContent: (sessionId: string, tabId: string | null, includeCommands: boolean) =>
			ipcRenderer.invoke('sessions:getDeferredContent', sessionId, tabId, includeCommands),
		/** Write an idle hidden tab's rows to a file of their own; the answer names that file. */
		parkTranscript: (
			sessionId: string,
			tabId: string,
			rows: ParkableRow[]
		): Promise<ParkTranscriptResult> =>
			ipcRenderer.invoke('sessions:parkTranscript', sessionId, tabId, rows),
		/** The rows a tab's `parkedTranscript` marker names, or why they could not be read. */
		readParkedTranscript: (parkedTranscript: unknown): Promise<ParkedTranscriptReadResult> =>
			ipcRenderer.invoke('sessions:readParkedTranscript', parkedTranscript),
		getFileTabContent: (sessionId: string, tabId: string) =>
			ipcRenderer.invoke('sessions:getFileTabContent', sessionId, tabId),
		setAll: (sessions: StoredSession[], baselines?: StoredSession[]) =>
			ipcRenderer.invoke('sessions:setAll', sessions, baselines),
		/**
		 * Incremental persistence: merge `updates` into the stored sessions and
		 * remove any whose id is in `removeIds`. Preferred over `setAll` for
		 * debounced flushes - avoids cloning + serializing the entire sessions
		 * tree on every change.
		 */
		setMany: (updates: StoredSession[], removeIds: string[] = [], baselines?: StoredSession[]) =>
			ipcRenderer.invoke('sessions:setMany', updates, removeIds, baselines),
		/**
		 * An agent's env vars without their values, for a client that may not read them.
		 * `toolType` is the provider the client shows; the host refuses when it has another.
		 */
		getEnvVars: (sessionId: string, toolType: ToolType): Promise<AgentEnvVarEntry[]> =>
			ipcRenderer.invoke('sessions:getEnvVars', sessionId, toolType),
		/** Change an agent's env vars one by one on the host; resolves to the new list. */
		editEnvVars: (
			sessionId: string,
			toolType: ToolType,
			changes: AgentEnvVarChange[]
		): Promise<AgentEnvVarEntry[]> =>
			ipcRenderer.invoke('sessions:editEnvVars', sessionId, toolType, changes),
		getActiveSessionId: () => ipcRenderer.invoke('sessions:getActiveSessionId') as Promise<string>,
		setActiveSessionId: (id: string) => ipcRenderer.invoke('sessions:setActiveSessionId', id),
		publishTranscript: (patch: SessionTranscriptPatch, requestId?: string) =>
			ipcRenderer.invoke('sessions:publishTranscript', patch, requestId),
		hasTranscriptSubscribers: (): Promise<boolean> =>
			ipcRenderer.invoke('sessions:hasTranscriptSubscribers'),
		onTranscriptSubscribersChanged: (handler: (active: boolean) => void) =>
			subscribeIpc('sessions:transcriptSubscribersChanged', handler),
		onTranscriptSync: (handler: (patch: SessionTranscriptPatch) => void) =>
			subscribeIpc('sessions:transcriptSync', handler),
		onTranscriptRequest: (
			handler: (request: {
				sessionId: string;
				tabId: string;
				requestId: string;
				metadataOnly?: boolean;
			}) => void
		) => subscribeIpc('sessions:transcriptRequest', handler),
		/**
		 * Listen for main-side focus requests (plugin `sessions.focus` verb). The
		 * main store write alone is invisible to the live renderer store, so the
		 * renderer must apply the jump itself through the canonical helpers.
		 */
		onFocusRequest: (handler: (payload: { sessionId: string; tabId?: string }) => void) =>
			subscribeIpc('sessions:focus-request', handler),
		/**
		 * Listen for agents another client added or closed. Desktop windows and
		 * web-desktop clients each hold their own session tree and flush it to the
		 * same store, so without this push a client only learns what the others did
		 * by reloading - and its stale copy resurrects agents they closed.
		 */
		onLifecycleSync: (
			handler: (payload: {
				added: StoredSession[];
				removedIds: string[];
				updated?: StoredSession[];
				baselines?: StoredSession[];
			}) => void
		) => subscribeIpc('sessions:lifecycleSync', handler),
	};
}

/**
 * Creates the groups persistence API object for preload exposure
 */
export function createGroupsApi() {
	return {
		getAll: () => ipcRenderer.invoke('groups:getAll'),
		setAll: (groups: Group[], baseline: Group[]) =>
			ipcRenderer.invoke('groups:setAll', groups, baseline),
	};
}

/**
 * Creates the agent error handling API object for preload exposure
 */
export function createAgentErrorApi() {
	return {
		clearError: (sessionId: string) => ipcRenderer.invoke('agent:clearError', sessionId),
		retryAfterError: (
			sessionId: string,
			options?: {
				prompt?: string;
				newSession?: boolean;
			}
		) => ipcRenderer.invoke('agent:retryAfterError', sessionId, options),
	};
}

export type SettingsApi = ReturnType<typeof createSettingsApi>;
export type SessionsApi = ReturnType<typeof createSessionsApi>;
export type GroupsApi = ReturnType<typeof createGroupsApi>;
export type AgentErrorApi = ReturnType<typeof createAgentErrorApi>;
