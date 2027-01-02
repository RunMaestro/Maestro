import { beforeEach, describe, expect, it } from 'vitest';
import {
	buildSettingCommands,
	MAX_SETTING_ROWS,
} from '../../../../../renderer/components/QuickActionsModal/commands/settingCommands';
import {
	ALL_SEARCHABLE_SETTINGS,
	pluginPanelSettings,
} from '../../../../../renderer/components/Settings/searchableSettings';
import { useModalStore } from '../../../../../renderer/stores/modalStore';
import { resetStore } from '../../../../helpers';

const ids = (query: string, encoreFeatures = {}) =>
	buildSettingCommands({ query, encoreFeatures }).map((row) => row.id);

describe('buildSettingCommands', () => {
	beforeEach(() => resetStore(useModalStore));

	it.each(['prevent sleeping', 'prevent sleeps', 'prevent sleep'])(
		'opens Settings at the sleep setting for "%s"',
		(query) => {
			const [row] = buildSettingCommands({ query, encoreFeatures: {} });
			expect(row).toMatchObject({
				id: 'setting:general-power',
				label: 'Settings: Prevent Sleep While Working',
				subtext: 'Settings > General',
			});

			row.action();
			expect(useModalStore.getState().getData('settings')).toEqual({
				tab: 'general',
				settingId: 'general-power',
			});
		}
	);

	it('lists nothing until something is typed', () => {
		expect(ids('')).toEqual([]);
		expect(ids('   ')).toEqual([]);
	});

	it('leaves out the settings of an Encore Feature that is off', () => {
		expect(ids('cue safety', { maestroCue: true })).toContain('setting:encore-cue-safety');
		expect(ids('cue safety', { maestroCue: false })).not.toContain('setting:encore-cue-safety');
	});

	it('caps a broad query', () => {
		expect(ids('agent')).toHaveLength(MAX_SETTING_ROWS);
	});

	it.each(['Settings:', 'settings', 'Setting', 'Settings: '])(
		'lists them all for "%s"',
		(query) => {
			const on = Object.fromEntries(
				ALL_SEARCHABLE_SETTINGS.flatMap((s) => [s.requiresEncore, s.encoreTile])
					.filter((flag) => flag !== undefined)
					.map((flag) => [flag, true])
			);
			const rows = buildSettingCommands({ query, encoreFeatures: on });
			expect(rows).toHaveLength(ALL_SEARCHABLE_SETTINGS.length);
			expect(rows.every((row) => row.label.startsWith('Settings: '))).toBe(true);
		}
	);

	it('has no limit once the prefix is typed', () => {
		expect(ids('settings: agent').length).toBeGreaterThan(MAX_SETTING_ROWS);
	});

	it('jumps to the stand-in anchor of a setting whose control is outside Settings', () => {
		const row = buildSettingCommands({
			query: 'cue retention',
			encoreFeatures: { maestroCue: true },
		}).find((entry) => entry.id === 'setting:cue-history-retention');
		row?.action();
		const data = useModalStore.getState().getData('settings');
		expect(data?.settingId).toBeDefined();
		expect(data?.settingId).not.toBe('cue-history-retention');
	});

	it('finds a plugin settings panel and opens it by way of Plugins', () => {
		const panel = {
			id: 'acme/prefs',
			localId: 'prefs',
			pluginId: 'acme',
			title: 'Acme Preferences',
			entry: 'prefs.html',
			placement: 'settings' as const,
			size: 'default' as const,
		};
		const [row] = buildSettingCommands({
			query: 'acme',
			encoreFeatures: {},
			additionalSettings: pluginPanelSettings([panel, { ...panel, id: 'x', placement: 'modal' }]),
		});
		row.action();
		expect(useModalStore.getState().getData('settings')).toEqual({
			tab: 'encore',
			settingId: 'plugin-settings:acme/prefs',
		});
	});
});
