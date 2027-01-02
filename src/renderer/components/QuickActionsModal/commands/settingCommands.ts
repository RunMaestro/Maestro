import type { EncoreFeatureFlags } from '../../../types';
import { useModalStore } from '../../../stores/modalStore';
import { searchSettings, type SearchableSetting } from '../../Settings/searchableSettings';
import type { QuickAction } from '../types';

/** In front of every setting's name, so a row says what it is and `Settings:` lists them all. */
const SETTING_LABEL_PREFIX = 'Settings: ';

/**
 * The most settings a query lists. A broad word ("agent") matches dozens, and
 * the row that searches conversations comes after them. Typing the prefix asks
 * for settings only, so then there is no limit.
 */
export const MAX_SETTING_ROWS = 20;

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
 * answer to a query, not commands to browse. `Settings` or `Settings:` lists
 * every one of them.
 */
export function buildSettingCommands({
	query,
	encoreFeatures,
	additionalSettings,
	studio = false,
}: BuildSettingCommandsArgs): QuickAction[] {
	const prefixed = /^\s*settings?\s*(:|$)/i.test(query);
	const search = prefixed && !query.includes(':') ? SETTING_LABEL_PREFIX : query;
	return searchSettings(search, additionalSettings, encoreFeatures)
		.slice(0, prefixed ? undefined : MAX_SETTING_ROWS)
		.map((setting) => ({
			id: `setting:${setting.id}`,
			label: `${SETTING_LABEL_PREFIX}${setting.label}`,
			subtext: `Settings > ${setting.tabLabel}`,
			...(studio ? { section: 'Settings' } : {}),
			action: () => openSetting(setting),
		}));
}
