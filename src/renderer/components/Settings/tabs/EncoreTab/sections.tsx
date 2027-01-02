/**
 * Encore Feature configuration sections. Each is the body of its feature tile's
 * Settings sub-tab, and reads its own settings so the Settings search can mount
 * it inline too (see settingsSections.ts). A section only counts as available
 * while its feature is on - an off Encore Feature has nothing to configure.
 */

import { lazy, Suspense } from 'react';
import type { EncoreFeatureFlags } from '../../../../types';
import type { SettingsSectionDef, SettingsSectionProps } from '../../settingsSections';
import { THROUGHPUT_GAUGE_SETTING_IDS } from '../../searchableSettingsEncore';
import { CoworkingSetup } from '../../CoworkingSetup';
import {
	ComputerHistorySection,
	CueSettingsSection,
	DataviewSection,
	DirectorNotesSection,
	MaestroRunSection,
	OmpWorkbenchSection,
	PianolaSection,
	QuickChatSection,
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
 * Features absent from this list have no inline config - the detail pane falls
 * back to their own affordance.
 */
export const ENCORE_SECTIONS: readonly EncoreSettingsSectionDef[] = [
	encoreSection('pianola', ['encore-pianola-web-owner', 'encore-pianola-auto-fix'], PianolaSection),
	encoreSection(
		'usageStats',
		[
			'encore-usage-stats',
			'encore-usage-stats-lookback',
			'encore-wakatime',
			'encore-wakatime-detailed',
			'encore-wakatime-api-key',
		],
		UsageStatsSection
	),
	encoreSection('symphony', ['encore-symphony'], SymphonyRegistrySection),
	encoreSection(
		'maestroCue',
		[
			'encore-cue',
			'encore-cue-safety',
			'encore-cue-boundary-preset',
			'encore-cue-susfactor',
			'encore-cue-susfactor-fail-mode',
			'encore-cue-custom-limits',
			'encore-cue-timeout',
			'encore-cue-source-failure',
			'encore-cue-max-concurrent',
			'encore-cue-queue-size',
			'encore-cue-command-lane',
		],
		CueSettingsSection
	),
	encoreSection(
		'directorNotes',
		[
			'encore-director-notes',
			'encore-director-notes-provider',
			'encore-director-notes-auto-provider',
			'encore-director-notes-lookback',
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
			'coworking-browser-interaction',
			'coworking-ask-before-actions',
		],
		Coworking
	),
	encoreSection(
		'computerHistory',
		[
			'encore-computer-history',
			'encore-computer-history-recorder',
			'encore-computer-history-permission',
			'encore-computer-history-keep-days',
			'encore-computer-history-max-size',
			'encore-computer-history-window-text',
			'encore-computer-history-rules',
			'encore-computer-history-digests',
			'encore-computer-history-digest-agent',
			'encore-computer-history-rollups',
			'encore-computer-history-clear',
		],
		ComputerHistorySection
	),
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
		['encore-throughput-gauge', 'encore-throughput-gauge-display', ...THROUGHPUT_GAUGE_SETTING_IDS],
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
			'encore-crew-flashmob-runtime',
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
];
