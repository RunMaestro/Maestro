/**
 * usePluginContributions - the renderer's read seam for active plugin
 * contributions (themes, prompts, command macros, settings, ...).
 *
 * Fetches the aggregated contributions over IPC on mount and re-fetches whenever
 * the plugin registry changes (install/uninstall/enable/disable). When the
 * `plugins` Encore flag is off the hook makes no IPC call and holds no
 * subscription: it returns empty buckets, so consumers can call it
 * unconditionally and merge nothing when plugins are disabled. Switching the
 * flag on re-runs the read. (Main also rejects the IPC with 'PluginsDisabled';
 * that is treated as feature-off too.)
 */

import { useState, useEffect } from 'react';
import type { AggregatedContributions } from '../../shared/plugins/contributions';
import { useSettingsStore } from '../stores/settingsStore';

const EMPTY: AggregatedContributions = {
	themes: [],
	iconPacks: [],
	crewPersonaPacks: [],
	prompts: [],
	settings: [],
	commandMacros: [],
	cueTriggers: [],
	commands: [],
	panels: [],
	agents: [],
	tools: [],
	keybindings: [],
	uiItems: [],
	hostViews: [],
	groupings: [],
	errorsByPlugin: {},
};

type ContributionsState = AggregatedContributions & { isLoading: boolean };
type ContributionsListener = (state: ContributionsState) => void;
type PluginsApi = NonNullable<typeof window.maestro.plugins>;

interface SharedPluginChannel {
	state: ContributionsState;
	listeners: Set<ContributionsListener>;
	requestGeneration: number;
	unsubscribeHost: (() => void) | null;
	started: boolean;
}

const sharedChannels = new WeakMap<PluginsApi, SharedPluginChannel>();

function getOrCreateChannel(plugins: PluginsApi): SharedPluginChannel {
	let channel = sharedChannels.get(plugins);
	if (!channel) {
		channel = {
			state: { ...EMPTY, isLoading: true },
			listeners: new Set(),
			requestGeneration: 0,
			unsubscribeHost: null,
			started: false,
		};
		sharedChannels.set(plugins, channel);
	}
	return channel;
}

function emitChannel(channel: SharedPluginChannel, next: ContributionsState): void {
	channel.state = next;
	for (const listener of channel.listeners) {
		listener(next);
	}
}

function loadChannel(plugins: PluginsApi, channel: SharedPluginChannel): void {
	const generation = ++channel.requestGeneration;
	void plugins
		.contributions()
		.then((next) => {
			if (generation !== channel.requestGeneration || channel.listeners.size === 0) return;
			emitChannel(channel, { ...next, isLoading: false });
		})
		.catch(() => {
			// 'PluginsDisabled' or any read failure -> behave as feature-off.
			if (generation !== channel.requestGeneration || channel.listeners.size === 0) return;
			emitChannel(channel, { ...EMPTY, isLoading: false });
		});
}

function subscribeChannel(plugins: PluginsApi, listener: ContributionsListener): () => void {
	const channel = getOrCreateChannel(plugins);
	channel.listeners.add(listener);
	if (!channel.started) {
		channel.state = { ...EMPTY, isLoading: true };
		try {
			channel.unsubscribeHost = plugins.onChanged((activePanelIds) => {
				// The host sends live, grant-filtered panel IDs. Remove revoked guests
				// immediately while retaining unaffected guests and their unsaved edits.
				// A legacy notification without IDs cannot confirm eligibility.
				emitChannel(channel, {
					...EMPTY,
					isLoading: true,
					// Groupings are presentation-only. A transient empty list makes the
					// sidebar persist its manual fallback, losing the selected grouping.
					// Keep them until the authoritative read confirms removal or fails.
					groupings: channel.state.groupings,
					panels: channel.state.panels.filter((panel) => activePanelIds?.includes(panel.id)),
				});
				loadChannel(plugins, channel);
			});
			channel.started = true;
			listener(channel.state);
			loadChannel(plugins, channel);
		} catch {
			channel.listeners.delete(listener);
			listener({ ...EMPTY, isLoading: false });
			return () => {};
		}
	} else {
		listener(channel.state);
	}

	return () => {
		channel.listeners.delete(listener);
		if (channel.listeners.size === 0) {
			channel.requestGeneration++;
			channel.unsubscribeHost?.();
			channel.unsubscribeHost = null;
			channel.started = false;
		}
	};
}

function isEmptyContributions(state: ContributionsState): boolean {
	return (
		!state.isLoading &&
		state.themes.length === 0 &&
		state.iconPacks.length === 0 &&
		state.crewPersonaPacks.length === 0 &&
		state.prompts.length === 0 &&
		state.settings.length === 0 &&
		state.commandMacros.length === 0 &&
		state.cueTriggers.length === 0 &&
		state.commands.length === 0 &&
		state.panels.length === 0 &&
		state.agents.length === 0 &&
		state.tools.length === 0 &&
		state.keybindings.length === 0 &&
		state.uiItems.length === 0 &&
		state.hostViews.length === 0 &&
		state.groupings.length === 0 &&
		Object.keys(state.errorsByPlugin).length === 0
	);
}

export function usePluginContributions(): AggregatedContributions & { isLoading: boolean } {
	const pluginsEnabled = useSettingsStore((s) => s.encoreFeatures?.plugins === true);
	const [contributions, setContributions] = useState<ContributionsState>(() => ({
		...EMPTY,
		isLoading: pluginsEnabled && Boolean(window.maestro?.plugins),
	}));

	useEffect(() => {
		// The plugins API is absent in the web build (and before the preload bridge
		// is ready); treat that exactly like feature-off and stay on empty buckets.
		const plugins = window.maestro?.plugins;
		if (!pluginsEnabled || !plugins) {
			setContributions((prev) =>
				isEmptyContributions(prev) ? prev : { ...EMPTY, isLoading: false }
			);
			return;
		}
		return subscribeChannel(plugins, setContributions);
	}, [pluginsEnabled]);

	return contributions;
}
