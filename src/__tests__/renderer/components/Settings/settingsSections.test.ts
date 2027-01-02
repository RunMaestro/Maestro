/**
 * Tests for settingsSections.ts - the registry that lets the Settings search
 * render a section inline.
 */

import { describe, it, expect } from 'vitest';
import {
	ALL_SETTINGS_SECTIONS,
	findSettingsSection,
	type SettingsSectionDef,
} from '../../../../renderer/components/Settings/settingsSections';
import {
	ALL_SEARCHABLE_SETTINGS,
	findSearchableSetting,
} from '../../../../renderer/components/Settings/searchableSettings';
import { AUTOMATION_SECTIONS } from '../../../../renderer/components/Settings/tabs/AutomationTab/sections';
import { CONVERSATIONS_SECTIONS } from '../../../../renderer/components/Settings/tabs/ConversationsTab/sections';
import { DISPLAY_SECTIONS } from '../../../../renderer/components/Settings/tabs/DisplayTab/sections';
import {
	ENCORE_SECTIONS,
	PLUGIN_SECTIONS,
} from '../../../../renderer/components/Settings/tabs/EncoreTab/sections';
import { ENVIRONMENT_SECTIONS } from '../../../../renderer/components/Settings/tabs/EnvironmentTab/sections';
import { GENERAL_SECTIONS } from '../../../../renderer/components/Settings/tabs/GeneralTab/sections';
import { useSettingsStore } from '../../../../renderer/stores/settingsStore';

const REGISTRY_IDS = new Set(ALL_SEARCHABLE_SETTINGS.map((s) => s.id));

/**
 * Entries on a sectioned tab that have no inline section on purpose: the
 * Encore tiles (turning a feature on goes through its permission review, so
 * those results jump to the tile), the plugin marketplace itself, and the Cue
 * retention dial, which lives in the Cue modal rather than in Settings.
 */
const NO_INLINE_SECTION = new Set([
	'encore-plugins',
	'encore-pianola',
	'encore-concerto',
	'encore-groups-plus',
	'encore-studio',
	'encore-web-login',
	'cue-history-retention',
]);

describe('settingsSections', () => {
	it('gives every section a unique key within the registry', () => {
		const keys = ALL_SETTINGS_SECTIONS.map((s) => s.key);
		expect(new Set(keys).size).toBe(keys.length);
	});

	it('lists only ids that exist in the searchable-settings registry', () => {
		const unknown = ALL_SETTINGS_SECTIONS.flatMap((s) => s.settingIds).filter(
			(id) => !REGISTRY_IDS.has(id)
		);
		expect(unknown).toEqual([]);
	});

	it('assigns each setting id to at most one section', () => {
		const ids = ALL_SETTINGS_SECTIONS.flatMap((s) => s.settingIds);
		expect(new Set(ids).size).toBe(ids.length);
	});

	it('covers every entry of a sectioned tab except the deliberate jumps', () => {
		const sectionedTabs = new Set([
			'general',
			'conversations',
			'automation',
			'environment',
			'display',
			'encore',
		]);
		const uncovered = ALL_SEARCHABLE_SETTINGS.filter(
			(s) => sectionedTabs.has(s.tab) && !NO_INLINE_SECTION.has(s.id) && !findSettingsSection(s.id)
		).map((s) => s.id);
		expect(uncovered).toEqual([]);
	});

	it('files every entry under the tab that draws its section', () => {
		const tabs: Array<[string, readonly SettingsSectionDef[]]> = [
			['general', GENERAL_SECTIONS],
			['conversations', CONVERSATIONS_SECTIONS],
			['automation', AUTOMATION_SECTIONS],
			['environment', ENVIRONMENT_SECTIONS],
			['display', DISPLAY_SECTIONS],
			['encore', [...ENCORE_SECTIONS, ...PLUGIN_SECTIONS]],
		];
		const misfiled = tabs.flatMap(([tab, sections]) =>
			sections
				.flatMap((section) => section.settingIds)
				.filter((id) => findSearchableSetting(id)?.tab !== tab)
				.map((id) => `${id} is drawn on ${tab}`)
		);
		expect(misfiled).toEqual([]);
	});

	it('finds the section that renders a nested setting id', () => {
		expect(findSettingsSection('general-group-cue-entries')?.key).toBe('history');
		expect(findSettingsSection('display-left-panel-collapsed-initials')?.key).toBe('leftSidePanel');
		expect(findSettingsSection('theme-picker')).toBeUndefined();
	});

	it('makes an Encore section available only while its feature is on', () => {
		const directorNotes = ENCORE_SECTIONS.find((s) => s.flag === 'directorNotes')!;
		const state = useSettingsStore.getState();
		expect(
			directorNotes.isAvailable!({
				...state,
				encoreFeatures: { ...state.encoreFeatures, directorNotes: false },
			})
		).toBe(false);
		expect(
			directorNotes.isAvailable!({
				...state,
				encoreFeatures: { ...state.encoreFeatures, directorNotes: true },
			})
		).toBe(true);
	});
});
