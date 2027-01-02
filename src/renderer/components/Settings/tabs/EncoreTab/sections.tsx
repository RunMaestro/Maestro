/**
 * Encore Feature configuration sections. Each is the body of its feature tile's
 * Settings sub-tab, and reads its own settings so the Settings search can mount
 * it inline too (see settingsSections.ts). A section only counts as available
 * while its feature is on - an off Encore Feature has nothing to configure.
 */

import { lazy, Suspense } from 'react';
import { RELAY_PLUGIN_ID } from '../../../../../shared/plugins/relay-identity';
import type { EncoreFeatureFlags } from '../../../../types';
import type { SettingsSectionDef, SettingsSectionProps } from '../../settingsSections';
import { CoworkingSetup } from '../../CoworkingSetup';
import { ACappellaSettingsBody } from '../../ACappella';
import { useSettingsStore } from '../../../../stores/settingsStore';
import { ENCORE_SETTINGS } from '../../searchableSettingsEncore';
import {
	ComputerHistorySection,
	CueSettingsSection,
	DataviewSection,
	DirectorNotesSection,
	MaestroRunSection,
	OmpWorkbenchSection,
	PianolaSection,
	QuickChatSection,
	RelaySection,
	SketchBookSection,
	SymphonyRegistrySection,
	ThroughputGaugeSection,
	UsageStatsSection,
} from './components';

function Coworking({ theme }: SettingsSectionProps) {
	return (
		<div data-setting-id="encore-coworking">
			<CoworkingSetup theme={theme} />
		</div>
	);
}

export interface EncoreSettingsSectionDef extends SettingsSectionDef {
	/** The Encore Feature whose tile shows this section. */
	flag: keyof EncoreFeatureFlags;
}

function encoreSection(
	flag: keyof EncoreFeatureFlags,
	settingIds: readonly string[],
	Component: SettingsSectionDef['Component']
): EncoreSettingsSectionDef {
	return {
		key: flag,
		flag,
		settingIds,
		Component,
		isAvailable: (settings) => Boolean(settings.encoreFeatures[flag]),
	};
}

const LazyCrewSettingsSection = lazy(() =>
	import('../../CrewSettingsSection').then((m) => ({ default: m.CrewSettingsSection }))
);

function CrewSettings({ theme, isOpen }: SettingsSectionProps) {
	return (
		<Suspense fallback={null}>
			<LazyCrewSettingsSection theme={theme} isOpen={isOpen} />
		</Suspense>
	);
}

/**
 * A Cappella's whole configuration is one body. It renders while the feature is
 * off too: the Models page's reclaim-disk offer exists for the moment after A
 * Cappella is switched off. The search still shows it inline only while on.
 */
function ACappella({ theme }: SettingsSectionProps) {
	const enabled = useSettingsStore((s) => s.encoreFeatures.aCappella === true);
	return <ACappellaSettingsBody theme={theme} enabled={enabled} />;
}

/** Every A Cappella search entry: the one body above renders them all. */
const A_CAPPELLA_SETTING_IDS = ENCORE_SETTINGS.map((setting) => setting.id).filter(
	(id) => id === 'encore-a-cappella' || id.startsWith('encore-a-cappella-')
);

/**
 * Features absent from this list have no inline config - the detail pane falls
 * back to their own affordance.
 */
export const ENCORE_SECTIONS: readonly EncoreSettingsSectionDef[] = [
	encoreSection('pianola', ['encore-pianola-web-owner', 'encore-pianola-auto-fix'], PianolaSection),
	encoreSection('usageStats', ['encore-usage-stats'], UsageStatsSection),
	encoreSection('symphony', ['encore-symphony'], SymphonyRegistrySection),
	encoreSection(
		'maestroCue',
		[
			'encore-cue',
			'encore-cue-safety',
			'encore-cue-command-lane',
			'encore-cue-second-opinion',
			'encore-cue-save-battery',
		],
		CueSettingsSection
	),
	encoreSection(
		'directorNotes',
		[
			'encore-director-notes',
			'encore-director-notes-provider',
			'encore-director-notes-default-mode',
			'encore-director-notes-ideal-end-state',
			'encore-director-notes-computer-history',
		],
		DirectorNotesSection
	),
	encoreSection(
		'coworking',
		[
			'encore-coworking',
			'coworking-background-browsers',
			'coworking-browser-typing-without-confirmation',
		],
		Coworking
	),
	encoreSection('computerHistory', ['encore-computer-history'], ComputerHistorySection),
	encoreSection('sketchBook', ['encore-sketch-book'], SketchBookSection),
	encoreSection('maestroRun', ['encore-maestro-run'], MaestroRunSection),
	encoreSection(
		'quickChat',
		[
			'encore-quick-chat',
			'encore-quick-chat-agent',
			'encore-quick-chat-default-tab',
			'encore-quick-chat-ephemeral-history',
			'encore-quick-chat-hotkey',
			'encore-quick-chat-model',
			'encore-quick-chat-persistent',
		],
		QuickChatSection
	),
	encoreSection(
		'throughputGauge',
		['encore-throughput-gauge', 'encore-throughput-gauge-display'],
		ThroughputGaugeSection
	),
	encoreSection(
		'dataview',
		['encore-dataview', 'encore-dataview-js', 'encore-dataview-trusted-roots'],
		DataviewSection
	),
	encoreSection(
		'crew',
		[
			'encore-crew',
			'encore-crew-setup',
			'encore-crew-posture',
			'encore-crew-workspace-scope',
			'encore-crew-banter-level',
			'encore-crew-ai-polish',
			'encore-crew-local-inference',
			'encore-crew-power-user',
			'encore-crew-sanitized-share',
			'encore-crew-status-bar',
			'encore-crew-chaos-drill',
		],
		CrewSettings
	),
	encoreSection(
		'ompWorkbench',
		[
			'encore-omp-workbench',
			'encore-omp-workbench-warm-rpc',
			'encore-omp-workbench-auto-native',
			'encore-omp-workbench-lean-wrapper',
			'encore-omp-workbench-power-status',
			'encore-omp-workbench-editable-todos',
			'encore-omp-workbench-delete-guards',
			'encore-omp-workbench-large-transcripts',
			'encore-omp-workbench-composer-vim',
		],
		OmpWorkbenchSection
	),
	encoreSection('aCappella', A_CAPPELLA_SETTING_IDS, ACappella),
];

export interface PluginSettingsSectionDef extends SettingsSectionDef {
	/** The installed plugin whose details pane shows this section. */
	pluginId: string;
}

/** Settings Maestro itself owns for one installed plugin, shown on that plugin's page. */
export const PLUGIN_SECTIONS: readonly PluginSettingsSectionDef[] = [
	{
		key: 'relay',
		pluginId: RELAY_PLUGIN_ID,
		settingIds: ['general-relay-archive'],
		Component: RelaySection,
		isAvailable: (settings) => Boolean(settings.encoreFeatures.plugins),
	},
];
