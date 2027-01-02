import type { EncoreFeatureFlags } from '../../../types';
import { useModalStore } from '../../../stores/modalStore';
import { searchSettings, type SearchableSetting } from '../../Settings/searchableSettings';
import type { QuickAction } from '../types';

/**
 * The most settings one query lists. A broad word ("agent") matches dozens, and
 * Settings has its own search for reading through them all.
 */
export const MAX_SETTING_ROWS = 10;

interface BuildSettingCommandsArgs {
	query: string;
	encoreFeatures: Partial<EncoreFeatureFlags>;
	/** Settings that are not in the registry: the plugin settings panels. */
	additionalSettings?: SearchableSetting[];
	/** Studio draws the main list in headed sections. */
	studio?: boolean;
}

/** Open Settings on the setting's tab, scrolled to it: the jump a Settings search makes. */
function openSetting({ id, tab, jumpToId }: SearchableSetting): void {
	useModalStore.getState().openModal('settings', {
		// A plugin's tab exists once its panel loads; Settings goes there from Plugins.
		tab: tab.startsWith('plugin-settings:')
			? 'encore'
			: (tab as Exclude<typeof tab, `plugin-settings:${string}`>),
		settingId: jumpToId ?? id,
	});
}

/**
 * One row per setting the query finds, best match first, from the same search
 * the Settings modal runs. Empty until something is typed: settings are an
 * answer to a query, not commands to browse.
 */
export function buildSettingCommands({
	query,
	encoreFeatures,
	additionalSettings,
	studio = false,
}: BuildSettingCommandsArgs): QuickAction[] {
	return searchSettings(query, additionalSettings, encoreFeatures)
		.slice(0, MAX_SETTING_ROWS)
		.map((setting) => ({
			id: `setting:${setting.id}`,
			label: setting.label,
			subtext: `Settings > ${setting.tabLabel}`,
			...(studio ? { section: 'Settings' } : {}),
			action: () => openSetting(setting),
		}));
}
