import { useEffect, useMemo } from 'react';
import { useSettingsStore } from '../stores/settingsStore';
import { useCachedResource } from './utils/useCachedResource';

const PLUGIN_LIST_KEY = 'plugins:list';

/**
 * The plugins installed on this machine, enabled or not. Follows installs and
 * uninstalls while mounted. Empty, with no IPC call, while the `plugins` Encore
 * flag is off or in a build without the plugins API.
 */
export function useInstalledPluginIds(): ReadonlySet<string> {
	const pluginsEnabled = useSettingsStore((s) => s.encoreFeatures?.plugins === true);
	const available = pluginsEnabled && Boolean(window.maestro?.plugins);
	const { data, refresh } = useCachedResource(available ? PLUGIN_LIST_KEY : null, () =>
		window.maestro.plugins.list()
	);

	useEffect(() => {
		if (!available) return;
		return window.maestro.plugins.onChanged(() => void refresh());
	}, [available, refresh]);

	return useMemo(() => new Set(data?.plugins.map((plugin) => plugin.id)), [data]);
}

/** Is this plugin installed on this machine, enabled or not? See `useInstalledPluginIds()`. */
export function usePluginInstalled(pluginId: string): boolean {
	return useInstalledPluginIds().has(pluginId);
}
