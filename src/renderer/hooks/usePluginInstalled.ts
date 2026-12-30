import { useEffect } from 'react';
import { useSettingsStore } from '../stores/settingsStore';
import { useCachedResource } from './utils/useCachedResource';

const PLUGIN_LIST_KEY = 'plugins:list';

/**
 * Is this plugin installed on this machine, enabled or not? Follows installs and
 * uninstalls while mounted. False, with no IPC call, while the `plugins` Encore
 * flag is off or in a build without the plugins API.
 */
export function usePluginInstalled(pluginId: string): boolean {
	const pluginsEnabled = useSettingsStore((s) => s.encoreFeatures?.plugins === true);
	const available = pluginsEnabled && Boolean(window.maestro?.plugins);
	const { data, refresh } = useCachedResource(available ? PLUGIN_LIST_KEY : null, () =>
		window.maestro.plugins.list()
	);

	useEffect(() => {
		if (!available) return;
		return window.maestro.plugins.onChanged(() => void refresh());
	}, [available, refresh]);

	return data?.plugins.some((plugin) => plugin.id === pluginId) ?? false;
}
