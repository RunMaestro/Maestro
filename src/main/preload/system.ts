/**
 * Preload API for system operations
 *
 * Provides the window.maestro.dialog, fonts, shells, shell, tunnel, sync, devtools, power, updates, app namespaces
 */

import { ipcRenderer } from 'electron';
import { subscribeIpc } from './ipc-helpers';
import type { GlobalHotkeyStatus } from '../../shared/global-hotkeys';
import type { ParsedDeepLink, ShellInfo, UpdateStatus } from '../../shared/types';
import type { RollbackTargetsResult } from '../../shared/updateRollback';
import type { AppDiagnostics } from '../../shared/appDiagnostics';
import type { NamedTunnelSummary } from '../../shared/liveMode';
import type { StableLinkAction, StableLinkSummary } from '../../shared/stableLink';
export type { ShellInfo, UpdateStatus } from '../../shared/types';

/**
 * Creates the dialog API object for preload exposure
 */
export function createDialogApi() {
	return {
		selectFolder: () => ipcRenderer.invoke('dialog:selectFolder'),
		selectFile: (options: {
			filters?: Array<{ name: string; extensions: string[] }>;
			title?: string;
		}): Promise<string | null> => ipcRenderer.invoke('dialog:selectFile', options),
		saveFile: (options: {
			defaultPath?: string;
			filters?: Array<{ name: string; extensions: string[] }>;
			title?: string;
		}) => ipcRenderer.invoke('dialog:saveFile', options),
	};
}

/**
 * Creates the fonts API object for preload exposure
 */
export function createFontsApi() {
	return {
		detect: () => ipcRenderer.invoke('fonts:detect'),
	};
}

/**
 * Creates the shells API object for preload exposure
 */
export function createShellsApi() {
	return {
		detect: (): Promise<ShellInfo[]> => ipcRenderer.invoke('shells:detect'),
	};
}

/**
 * Creates the shell API object for preload exposure
 */
export function createShellApi() {
	return {
		openExternal: (url: string) => ipcRenderer.invoke('shell:openExternal', url),
		openPath: (itemPath: string) => ipcRenderer.invoke('shell:openPath', itemPath),
		trashItem: (itemPath: string) => ipcRenderer.invoke('shell:trashItem', itemPath),
		showItemInFolder: (itemPath: string) => ipcRenderer.invoke('shell:showItemInFolder', itemPath),
		copyTextToClipboard: (text: string) => ipcRenderer.invoke('clipboard:writeText', text),
		copyImageToClipboard: (dataUrl: string) => ipcRenderer.invoke('clipboard:writeImage', dataUrl),
		readImageFromClipboard: (): Promise<string | null> => ipcRenderer.invoke('clipboard:readImage'),
		/**
		 * Screenshot this window as a PNG data URL. `rect` (CSS pixels, relative
		 * to the viewport) limits the shot to one region. Resolves to null when
		 * there is nothing to capture.
		 */
		capturePage: (rect?: {
			x: number;
			y: number;
			width: number;
			height: number;
		}): Promise<string | null> => ipcRenderer.invoke('window:capturePage', rect),
	};
}

/**
 * Creates the tunnel API object for preload exposure
 */
export function createTunnelApi() {
	return {
		isCloudflaredInstalled: () => ipcRenderer.invoke('tunnel:isCloudflaredInstalled'),
		start: () => ipcRenderer.invoke('tunnel:start'),
		stop: () => ipcRenderer.invoke('tunnel:stop'),
		getStatus: () => ipcRenderer.invoke('tunnel:getStatus'),
		/** The saved named tunnel (no token), or null for a quick tunnel. */
		getNamedTunnel: (): Promise<NamedTunnelSummary | null> =>
			ipcRenderer.invoke('tunnel:getNamedTunnel'),
		/** Save the user's own tunnel, or clear it with null. Restarts a running tunnel. */
		setNamedTunnel: (
			input: { hostname: string; tunnel: string } | null
		): Promise<{
			success: boolean;
			error?: string;
			namedTunnel: NamedTunnelSummary | null;
			tunnel?: { success: boolean; url?: string; error?: string };
		}> => ipcRenderer.invoke('tunnel:setNamedTunnel', input),
		/** The stable link through runmaestro.ai (no write key), or null while it is off. */
		getStableLink: (): Promise<StableLinkSummary | null> =>
			ipcRenderer.invoke('tunnel:getStableLink'),
		/** Turn the stable link on, off, or replace it with a new one. */
		setStableLink: (
			action: StableLinkAction
		): Promise<{ success: boolean; error?: string; stableLink: StableLinkSummary | null }> =>
			ipcRenderer.invoke('tunnel:setStableLink', action),
	};
}

/**
 * Creates the sync API object for preload exposure
 */
export function createSyncApi() {
	return {
		getDefaultPath: (): Promise<string> => ipcRenderer.invoke('sync:getDefaultPath'),
		getSettings: (): Promise<{ customSyncPath?: string }> => ipcRenderer.invoke('sync:getSettings'),
		getCurrentStoragePath: (): Promise<string> => ipcRenderer.invoke('sync:getCurrentStoragePath'),
		selectSyncFolder: (): Promise<string | null> => ipcRenderer.invoke('sync:selectSyncFolder'),
		setCustomPath: (
			customPath: string | null
		): Promise<{
			success: boolean;
			migrated?: number;
			errors?: string[];
			requiresRestart?: boolean;
			error?: string;
		}> => ipcRenderer.invoke('sync:setCustomPath', customPath),
	};
}

/**
 * Creates the devtools API object for preload exposure
 */
export function createDevtoolsApi() {
	return {
		open: () => ipcRenderer.invoke('devtools:open'),
		close: () => ipcRenderer.invoke('devtools:close'),
		toggle: () => ipcRenderer.invoke('devtools:toggle'),
	};
}

/**
 * Creates the power API object for preload exposure
 */
export function createPowerApi() {
	return {
		setEnabled: (enabled: boolean): Promise<void> =>
			ipcRenderer.invoke('power:setEnabled', enabled),
		isEnabled: (): Promise<boolean> => ipcRenderer.invoke('power:isEnabled'),
		setKeepDisplayAwake: (keepAwake: boolean): Promise<void> =>
			ipcRenderer.invoke('power:setKeepDisplayAwake', keepAwake),
		getStatus: (): Promise<{
			enabled: boolean;
			blocking: boolean;
			reasons: string[];
			keepDisplayAwake: boolean;
			platform: 'darwin' | 'win32' | 'linux';
		}> => ipcRenderer.invoke('power:getStatus'),
		addReason: (reason: string): Promise<void> => ipcRenderer.invoke('power:addReason', reason),
		removeReason: (reason: string): Promise<void> =>
			ipcRenderer.invoke('power:removeReason', reason),
	};
}

/**
 * Creates the updates API object for preload exposure
 */
export function createUpdatesApi() {
	return {
		check: (
			includePrerelease?: boolean
		): Promise<{
			currentVersion: string;
			latestVersion: string;
			updateAvailable: boolean;
			assetsReady: boolean;
			versionsBehind: number;
			releases: Array<{
				tag_name: string;
				name: string;
				body: string;
				html_url: string;
				published_at: string;
			}>;
			releasesUrl: string;
			error?: string;
		}> => ipcRenderer.invoke('updates:check', includePrerelease),
		checkin: (): Promise<void> => ipcRenderer.invoke('updates:checkin'),
		download: (
			targetTag?: string
		): Promise<{ success: boolean; version?: string; error?: string }> =>
			ipcRenderer.invoke('updates:download', targetTag),
		/** Earlier releases installable on this platform, newest first. */
		listRollbackTargets: (includePrerelease?: boolean): Promise<RollbackTargetsResult> =>
			ipcRenderer.invoke('updates:listRollbackTargets', includePrerelease),
		/** Download an earlier release; the next restart installs it. */
		rollback: (
			targetTag: string
		): Promise<{ success: boolean; version?: string; error?: string }> =>
			ipcRenderer.invoke('updates:rollback', targetTag),
		install: (options?: {
			requireCueIdle?: boolean;
			expectedVersion?: string;
			attemptId?: string;
		}): Promise<{ accepted: boolean; busy?: boolean; work?: boolean; error?: string }> =>
			ipcRenderer.invoke('updates:install', options),
		getStatus: (): Promise<UpdateStatus> => ipcRenderer.invoke('updates:getStatus'),
		onStatus: (callback: (status: UpdateStatus) => void) =>
			subscribeIpc('updates:status', callback),
		setAllowPrerelease: (allow: boolean): Promise<void> =>
			ipcRenderer.invoke('updates:setAllowPrerelease', allow),
	};
}

/**
 * Creates the app lifecycle API object for preload exposure
 */
export function createAppApi() {
	return {
		/** Version, build commit, OS and architecture, for a bug report. */
		getDiagnostics: (): Promise<AppDiagnostics> => ipcRenderer.invoke('app:getDiagnostics'),
		onQuitConfirmationRequest: (callback: () => void) =>
			subscribeIpc('app:requestQuitConfirmation', () => callback()),
		confirmQuit: () => {
			ipcRenderer.send('app:quitConfirmed');
		},
		/**
		 * Check whether relaunching into the build on disk is supported right now
		 * (packaged build and launch target present/accessible).
		 */
		canRelaunch: (): Promise<{ success: boolean; error?: string }> =>
			ipcRenderer.invoke('app:canRelaunch'),
		/**
		 * Request a clean relaunch into the build currently on disk. Returns
		 * `{ success: false, error }` in unpackaged dev builds, when the launch
		 * target is missing, or if shutdown is already underway.
		 */
		relaunch: (): Promise<{ success: boolean; busy?: boolean; work?: boolean; error?: string }> =>
			ipcRenderer.invoke('app:relaunch'),
		cancelQuit: () => {
			ipcRenderer.send('app:quitCancelled');
		},
		/** Hold or release the execution queues in every window for a deferred quit. */
		setQuitQueueHold: (held: boolean) => {
			ipcRenderer.send('app:setQuitQueueHold', held);
		},
		/** Whether a deferred quit holds the execution queues, for a window opened after it. */
		getQuitQueueHold: (): Promise<boolean> => ipcRenderer.invoke('app:getQuitQueueHold'),
		/** Another window held or released the execution queues. */
		onQuitQueueHold: (callback: (held: boolean) => void) =>
			subscribeIpc('app:quitQueueHold', callback),
		/**
		 * Tell the main process the quit-confirmation modal is now showing and the
		 * user is deciding. Disarms the dead-renderer safety timeout so the app
		 * doesn't force-quit while the dialog is open.
		 */
		quitConfirmationPending: () => {
			ipcRenderer.send('app:quitConfirmationPending');
		},
		/** When the app started (ms since epoch). Format with `describeAppUptime()`. */
		getStartedAt: (): Promise<number> => ipcRenderer.invoke('app:getStartedAt'),
		/** This computer's hostname, raw. Show it with `displayHostName()`. */
		getHostName: (): Promise<string> => ipcRenderer.invoke('app:getHostName'),
		/**
		 * Tell the main process the renderer is saving sessions before confirming quit.
		 * Re-arms the safety timeout to a longer save deadline so slow writes can finish
		 * while a crashed renderer still lets the app quit.
		 */
		quitSavePending: (options?: { restartPrep?: boolean }) => {
			ipcRenderer.send('app:quitSavePending', options);
		},
		/**
		 * Tell the main process a deferred restart finished flushing sessions and
		 * is now running post-flush safety checks, switching the forced-quit save
		 * deadline to an abort-only preparation deadline.
		 */
		restartPrepPending: () => {
			ipcRenderer.send('app:restartPrepPending');
		},
		/**
		 * Tell the main process a deferred restart aborted during session save
		 * so the save deadline timer is disarmed.
		 */
		cancelQuitSave: () => {
			ipcRenderer.send('app:quitSaveCancelled');
		},
		/**
		 * Listen for system resume event (after sleep/suspend)
		 * Used to refresh settings that may have been reset during sleep, and to
		 * subtract the measured sleep gap from Auto Run durations. `sleptMs` is the
		 * gap the main process measured between suspend and resume.
		 */
		onSystemResume: (callback: (info: { sleptMs: number }) => void) =>
			subscribeIpc('app:systemResume', (info?: { sleptMs: number }) =>
				callback({ sleptMs: info?.sleptMs ?? 0 })
			),
		/**
		 * Listen for deep link navigation events (maestro:// URLs)
		 * Fired when the app is activated via a deep link from OS notification clicks,
		 * external apps, or CLI commands.
		 */
		/**
		 * Listen for keyboard shortcuts forwarded from browser tab webviews.
		 * When a webview has focus, keystrokes don't reach the renderer's window
		 * event listener, so the main process intercepts them and forwards here.
		 */
		onBrowserTabShortcutKey: (
			callback: (input: {
				key: string;
				code: string;
				meta: boolean;
				control: boolean;
				alt: boolean;
				shift: boolean;
			}) => void
		): (() => void) => subscribeIpc('browser-tab:shortcutKey', callback),
		onDeepLink: (callback: (deepLink: ParsedDeepLink) => void): (() => void) =>
			subscribeIpc('app:deepLink', callback),
		/**
		 * Listen for global hotkey registration failures (e.g. another app already
		 * owns the combo). Renderer should surface this to the user so they pick a
		 * different key. The payload names the failing hotkey id, because Maestro
		 * registers several and "a global hotkey failed" is not actionable.
		 */
		onGlobalHotkeyRegistrationFailed: (
			callback: (status: GlobalHotkeyStatus) => void
		): (() => void) => subscribeIpc('globalHotkey:registrationFailed', callback),
		/**
		 * Publish the renderer's merged shortcut bindings (bundled defaults plus
		 * the user's remaps) so the native application menu can display accurate
		 * accelerators next to each item.
		 */
		setMenuShortcutKeys: (keys: Record<string, string[]>) => {
			ipcRenderer.send('menu:setShortcutKeys', keys);
		},
		/**
		 * Listen for native application menu clicks. The payload is the shortcut
		 * id behind the clicked item; the renderer replays it as a keystroke so
		 * menu and keyboard share one dispatch path (see useAppMenuBridge).
		 */
		onMenuCommand: (callback: (shortcutId: string) => void): (() => void) =>
			subscribeIpc('menu:command', callback),
		/**
		 * Listen for native application menu items that open a UI surface by id
		 * (see shared/uiSurfaces.ts), such as Maestro > About Maestro.
		 */
		onMenuOpenSurface: (callback: (surfaceId: string) => void): (() => void) =>
			subscribeIpc('menu:openSurface', callback),
	};
}

export type DialogApi = ReturnType<typeof createDialogApi>;
export type FontsApi = ReturnType<typeof createFontsApi>;
export type ShellsApi = ReturnType<typeof createShellsApi>;
export type ShellApi = ReturnType<typeof createShellApi>;
export type TunnelApi = ReturnType<typeof createTunnelApi>;
export type SyncApi = ReturnType<typeof createSyncApi>;
export type DevtoolsApi = ReturnType<typeof createDevtoolsApi>;
export type PowerApi = ReturnType<typeof createPowerApi>;
export type UpdatesApi = ReturnType<typeof createUpdatesApi>;
export type AppApi = ReturnType<typeof createAppApi>;
