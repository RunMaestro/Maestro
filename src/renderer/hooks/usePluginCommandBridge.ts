/**
 * usePluginCommandBridge - mount ONCE near the App root. It does two things,
 * both against the SAME shared command registry:
 *
 *   1. Registers a curated set of STABLE global commands (open command palette,
 *      settings, usage dashboard, ...). Each `run` drives an existing modal
 *      store action, so the bridge needs nothing passed down from App - it is a
 *      single zero-arg hook call.
 *   2. Subscribes to the host's `plugins:run-ui-command` round-trip. When a
 *      plugin invokes the `ui:command` host method, the main process forwards
 *      the requested command id here; we run it through `runCommandById` and ack
 *      the boolean result so the host can report success/"unknown command" to
 *      the plugin.
 *
 * These commands are plugin-invokable only. The command palette does NOT surface
 * the registry: each of these globals already has a richer dedicated palette
 * entry (with shortcut/subtext) built by the QuickActionsModal command builders,
 * so surfacing the registry too would render duplicate rows.
 */

import { useEffect } from 'react';
import { registerCommand, runCommandById } from '../stores/pluginCommandRegistry';
import { useModalStore } from '../stores/modalStore';
import { useSettingsStore } from '../stores/settingsStore';

/**
 * Curated global command ids. These are part of the plugin-facing contract
 * (plugins invoke them by id via `ui.runCommand`) - keep them stable.
 */
function registerGlobalCommands(): () => void {
	const openModal = useModalStore.getState().openModal;
	const unregisters = [
		registerCommand({
			id: 'maestro.commandPalette.open',
			title: 'Open Command Palette',
			run: () => openModal('quickAction', { initialMode: 'main' }),
		}),
		registerCommand({
			id: 'maestro.settings.open',
			title: 'Open Settings',
			run: () => openModal('settings', { tab: undefined, settingId: undefined }),
		}),
		registerCommand({
			id: 'maestro.usageDashboard.open',
			title: 'Open Usage Dashboard',
			// The dashboard is an Encore Feature: a plugin cannot open what the
			// user has switched off.
			run: () => {
				if (useSettingsStore.getState().encoreFeatures.usageStats) {
					openModal('usageDashboard');
				}
			},
		}),
		registerCommand({
			id: 'maestro.shortcutsHelp.open',
			title: 'Open Keyboard Shortcuts',
			run: () => openModal('shortcutsHelp'),
		}),
		registerCommand({
			id: 'maestro.about.open',
			title: 'About Maestro',
			run: () => openModal('about'),
		}),
	];
	return () => {
		for (const unregister of unregisters) unregister();
	};
}

export function usePluginCommandBridge(): void {
	useEffect(() => {
		const unregister = registerGlobalCommands();

		// The plugins API is absent in the web build (and before the preload
		// bridge is ready); the curated commands still register for the palette,
		// we just skip the host round-trip subscription.
		const plugins = window.maestro?.plugins;
		const unsubscribe = plugins?.onRunUiCommand
			? plugins.onRunUiCommand((commandId, args) => runCommandById(commandId, args))
			: undefined;

		return () => {
			unsubscribe?.();
			unregister();
		};
	}, []);
}
