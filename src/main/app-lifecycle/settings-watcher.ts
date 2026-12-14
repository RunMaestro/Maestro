/**
 * Settings file watcher.
 * Watches for external changes to maestro-settings.json and maestro-agent-configs.json
 * so the running app picks up CLI-driven settings changes immediately.
 */

import fsSync from 'fs';
import { logger } from '../utils/logger';
import { createSafeSend, type GetBroadcastWindows } from '../utils/safe-send';
import { hadRecentInternalWrite } from '../stores/write-tracker';

/** Dependencies for settings watcher */
export interface SettingsWatcherDependencies {
	/**
	 * Enumerator for the windows the reload signal should reach. Must return
	 * EVERY open window (not just the main one) so a settings change - whether
	 * from maestro-cli or from another Maestro window - reloads settings in all
	 * windows. Targeting only the main window left secondary windows stuck on
	 * their mount-time settings (e.g. a theme switch never propagated to them).
	 */
	getBroadcastWindows: GetBroadcastWindows;
	/** Function to get the settings file directory (may differ from userData for synced settings) */
	getSettingsPath: () => string;
	/** Function to get the agent configs file directory */
	getAgentConfigsPath: () => string;
	/**
	 * Called after an EXTERNAL change to maestro-settings.json, so main-process
	 * consumers of a setting can re-read it.
	 *
	 * Notifying only the renderer is not enough for settings the main process
	 * acts on. `preventSleepEnabled` is the case that motivated this: the main
	 * process reads it once at startup and otherwise only learns about changes
	 * through the `power:setEnabled` IPC call the Settings UI makes. A CLI write
	 * (`maestro-cli settings set preventSleepEnabled false`) therefore updated
	 * the file and the renderer while leaving the OS-level power assertion held,
	 * so the user was told the feature was off while it was still on.
	 */
	onSettingsChangedExternally?: () => void;
	/**
	 * Called after an outside write to maestro-agent-configs.json (e.g. `maestro-cli settings agent
	 * set`), so main-process consumers that hold a copy (the agent detector's custom paths) re-read it.
	 */
	onAgentConfigsChangedExternally?: () => void;
}

/** Settings watcher instance */
export interface SettingsWatcher {
	/** Start watching for external file changes */
	start: () => void;
	/** Stop watching and cleanup */
	stop: () => void;
}

/**
 * Creates a settings file watcher that monitors maestro-settings.json and
 * maestro-agent-configs.json for external changes (e.g., from maestro-cli).
 *
 * When a change is detected, sends IPC events to the renderer so it can reload.
 * Uses debouncing to avoid excessive reloads from rapid writes.
 */
export function createSettingsWatcher(deps: SettingsWatcherDependencies): SettingsWatcher {
	const {
		getBroadcastWindows,
		getSettingsPath,
		getAgentConfigsPath,
		onSettingsChangedExternally,
		onAgentConfigsChangedExternally,
	} = deps;
	const safeSend = createSafeSend(getBroadcastWindows);
	const watchers: fsSync.FSWatcher[] = [];

	// Debounce to coalesce rapid writes. Self-caused events are dropped up front
	// via hadRecentInternalWrite() - see the comment in watchFile().
	let settingsDebounceTimer: ReturnType<typeof setTimeout> | null = null;
	let agentConfigsDebounceTimer: ReturnType<typeof setTimeout> | null = null;

	interface WatchedFileSpec {
		filename: string;
		channel: string;
		getDebounce: () => ReturnType<typeof setTimeout> | null;
		setDebounce: (t: ReturnType<typeof setTimeout> | null) => void;
		onExternalChange?: () => void;
	}

	function watchDirectory(dirPath: string, specs: WatchedFileSpec[]) {
		if (!fsSync.existsSync(dirPath)) {
			fsSync.mkdirSync(dirPath, { recursive: true });
		}

		const specsByFilename = new Map<string, WatchedFileSpec>();
		for (const spec of specs) {
			specsByFilename.set(spec.filename, spec);
		}
		const watchedNames = specs.map((s) => s.filename).join(', ');

		try {
			const watcher = fsSync.watch(dirPath, (_eventType, changedFile) => {
				if (!changedFile) return;
				const spec = specsByFilename.get(changedFile);
				if (!spec) return;

				// Our own writes land here too. Telling the renderer to reload
				// because of a write it just made is not merely wasteful: the
				// reload is async, so it can overwrite whatever the user typed
				// while it was in flight (the Conductor Profile textarea saves
				// on every keystroke, and the caret jumped to the end of the
				// field every time this fired). Checked at event time rather
				// than after the debounce so continuous typing stays suppressed.
				if (hadRecentInternalWrite(spec.filename)) {
					return;
				}

				// Debounce to coalesce rapid writes
				const existing = spec.getDebounce();
				if (existing) clearTimeout(existing);
				spec.setDebounce(
					setTimeout(() => {
						spec.setDebounce(null);
						logger.debug(
							`External change detected in ${spec.filename}, notifying renderer`,
							'SettingsWatcher'
						);
						safeSend(spec.channel);
						// Main-process consumers re-read too. A listener that
						// throws must not take down the watcher for everyone
						// else, so failures are logged and swallowed.
						try {
							spec.onExternalChange?.();
						} catch (error) {
							const message = error instanceof Error ? error.message : String(error);
							logger.error(
								`External-change listener failed for ${spec.filename}: ${message}`,
								'SettingsWatcher'
							);
						}
					}, 300)
				);
			});

			watcher.on('error', (error) => {
				logger.error(
					`Settings watcher error for ${watchedNames}: ${error.message}`,
					'SettingsWatcher'
				);
			});

			watchers.push(watcher);
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			logger.error(`Failed to watch ${watchedNames}: ${message}`, 'SettingsWatcher');
		}
	}

	return {
		start: () => {
			const settingsDir = getSettingsPath();
			const agentConfigsDir = getAgentConfigsPath();

			const settingsSpec: WatchedFileSpec = {
				filename: 'maestro-settings.json',
				channel: 'settings:externalChange',
				getDebounce: () => settingsDebounceTimer,
				setDebounce: (t) => {
					settingsDebounceTimer = t;
				},
				onExternalChange: onSettingsChangedExternally,
			};

			const agentConfigsSpec: WatchedFileSpec = {
				filename: 'maestro-agent-configs.json',
				channel: 'settings:externalChange',
				getDebounce: () => agentConfigsDebounceTimer,
				setDebounce: (t) => {
					agentConfigsDebounceTimer = t;
				},
				onExternalChange: onAgentConfigsChangedExternally,
			};

			// Deduplicate directory paths so identical dirs share a single fs.watch handle.
			const uniqueDirs = new Set([settingsDir, agentConfigsDir]);
			for (const dir of uniqueDirs) {
				const specs: WatchedFileSpec[] = [];
				if (dir === settingsDir) specs.push(settingsSpec);
				if (dir === agentConfigsDir) specs.push(agentConfigsSpec);
				watchDirectory(dir, specs);
			}

			logger.info('Settings file watcher started', 'Startup');
		},

		stop: () => {
			for (const watcher of watchers) {
				watcher.close();
			}
			watchers.length = 0;
			if (settingsDebounceTimer) clearTimeout(settingsDebounceTimer);
			if (agentConfigsDebounceTimer) clearTimeout(agentConfigsDebounceTimer);
		},
	};
}
