/**
 * General tab sections, in display order. Each one reads its own settings so
 * the tab and the Settings search can mount it independently (see
 * settingsSections.ts).
 */

import { Bug, Footprints, Globe2, Lightbulb, ScrollText, Volume2 } from 'lucide-react';
import { useSettingsValues } from '../../../../hooks/settings/useSettings';
import { notifyToast } from '../../../../stores/notificationStore';
import {
	DeclarativeSettingsSection,
	SectionCard,
	ToggleSettingRow,
	type SettingsSectionSpec,
} from '../../primitives';
import { SettingsSectionHeading } from '../../SettingsSectionHeading';
import type {
	SettingsSectionDef,
	SettingsSectionGroup,
	SettingsSectionProps,
} from '../../settingsSections';
import {
	AutoOptimizeSection,
	ConductorProfileSection,
	DefaultWorkingFolderSection,
	GlobalHotkeySection,
	MaestroCliSection,
	PowerSection,
	PrimaryAgentSection,
	QuitConfirmationSection,
	StorageLocationSection,
	UpdatesSection,
} from './components';

const LOG_LEVEL_SPEC: SettingsSectionSpec = {
	kind: 'choice',
	icon: ScrollText,
	heading: 'System Log Level',
	options: [
		{ value: 'debug', label: 'Debug', activeColor: '#6366f1' },
		{ value: 'info', label: 'Info', activeColor: '#3b82f6' },
		{ value: 'warn', label: 'Warn', activeColor: '#f59e0b' },
		{ value: 'error', label: 'Error', activeColor: '#ef4444' },
	],
	getValue: (s) => s.logLevel,
	setValue: (s, v) => void s.setLogLevel(String(v)),
	footer: 'Higher levels show fewer logs. Debug shows all logs, Error shows only errors.',
};

const WEB_INTERFACE_SPEC: SettingsSectionSpec = {
	kind: 'card',
	icon: Globe2,
	heading: 'Web Interface',
	rows: [
		{
			kind: 'toggle',
			key: 'webInterfaceAutoStart',
			title: 'Turn on web interface at launch',
			description:
				"Automatically make Maestro's full UI available in a browser. Enabling this also turns it on now.",
			getValue: (s) => s.webInterfaceAutoStart,
			setValue: (s, v) => s.setWebInterfaceAutoStart(v),
			ariaLabel: 'Turn on web interface at launch',
			clickableRow: true,
		},
	],
};

/** The credit the recording's licence (CC BY-SA 4.0) asks for, shown where it is switched on. */
export const APPLAUSE_CREDIT =
	'Applause: "2023-06-03 Ronacher Wien Schlussaplaus Publikum-Musical" by DrTrumpet, Wikimedia Commons, CC BY-SA 4.0.';

const APPLAUSE_SPEC: SettingsSectionSpec = {
	kind: 'checkbox',
	icon: Volume2,
	sectionLabel: 'Applause',
	title: 'Applause on level-up',
	description: `Play a short recording of real applause, once, when the Standing Ovation celebrates a new conductor level. Off by default. ${APPLAUSE_CREDIT}`,
	getValue: (s) => s.applauseOnLevelUp,
	setValue: (s, v) => s.setApplauseOnLevelUp(v),
};

const CRASH_REPORTING_SPEC: SettingsSectionSpec = {
	kind: 'checkbox',
	icon: Bug,
	sectionLabel: 'Privacy',
	title: 'Send anonymous crash reports',
	description:
		'Help improve Maestro by automatically sending crash reports. No personal data is collected. Changes take effect after restart.',
	getValue: (s) => s.crashReportingEnabled,
	setValue: (s, v) => s.setCrashReportingEnabled(v),
};

const USER_JOURNEY_SPEC: SettingsSectionSpec = {
	kind: 'checkbox',
	icon: Footprints,
	sectionLabel: 'User Journey',
	title: 'Record the files and pages you open in Maestro',
	description:
		'Agents read it with maestro-cli timeline to follow references like the file you just saved. Only names, paths, and page addresses are kept, on this computer, for 90 days. Turning it off stops recording.',
	getValue: (s) => s.userJourneyEnabled,
	setValue: (s, v) => s.setUserJourneyEnabled(v),
};

const LogLevel = ({ theme }: SettingsSectionProps) => (
	<DeclarativeSettingsSection
		data-setting-id="general-log-level"
		theme={theme}
		spec={LOG_LEVEL_SPEC}
	/>
);

const WebInterface = ({ theme }: SettingsSectionProps) => (
	<DeclarativeSettingsSection
		data-setting-id="general-web-interface-auto-start"
		theme={theme}
		spec={WEB_INTERFACE_SPEC}
	/>
);

const Applause = ({ theme }: SettingsSectionProps) => (
	<DeclarativeSettingsSection
		data-setting-id="general-applause"
		theme={theme}
		spec={APPLAUSE_SPEC}
	/>
);

function Privacy({ theme }: SettingsSectionProps) {
	return (
		<>
			<DeclarativeSettingsSection
				data-setting-id="general-crash-reporting"
				theme={theme}
				spec={CRASH_REPORTING_SPEC}
			/>
			<DeclarativeSettingsSection
				data-setting-id="general-user-journey"
				theme={theme}
				spec={USER_JOURNEY_SPEC}
			/>
		</>
	);
}

function Discovery({ theme }: SettingsSectionProps) {
	const { didYouKnowEnabled, setDidYouKnowEnabled, didYouKnowSeenTipIds, setDidYouKnowSeenTipIds } =
		useSettingsValues();
	return (
		<div>
			<SettingsSectionHeading icon={Lightbulb}>Discovery</SettingsSectionHeading>
			<SectionCard theme={theme}>
				<ToggleSettingRow
					data-setting-id="general-did-you-know"
					theme={theme}
					title="Show 'Did You Know?' on launch"
					description="Learn one Maestro feature each time you start the app, once you have an agent and about an hour of use. Open one any time from the command palette."
					checked={didYouKnowEnabled}
					onChange={setDidYouKnowEnabled}
					ariaLabel="Show 'Did You Know?' on launch"
					clickableRow
				/>
				<div
					data-setting-id="general-did-you-know-reset"
					className="pt-3 border-t"
					style={{ borderColor: theme.colors.border }}
				>
					<div className="font-medium" style={{ color: theme.colors.textMain }}>
						Show all tips again
					</div>
					<div className="text-xs opacity-70 mt-0.5 mb-2">
						Clears the list of tips you have already seen, so the rotation starts over.
					</div>
					<button
						type="button"
						onClick={() => {
							setDidYouKnowSeenTipIds([]);
							notifyToast({
								color: 'green',
								title: 'Tip rotation reset',
								message: 'All Did You Know? tips are ready to show again.',
							});
						}}
						disabled={didYouKnowSeenTipIds.length === 0}
						className="flex items-center gap-2 px-3 py-1.5 rounded text-xs font-medium transition-colors disabled:opacity-50"
						style={{
							backgroundColor: theme.colors.border,
							color: theme.colors.textMain,
						}}
					>
						Show all tips again
					</button>
				</div>
			</SectionCard>
		</div>
	);
}

function QuitConfirmation({ theme }: SettingsSectionProps) {
	const settings = useSettingsValues();
	return (
		<QuitConfirmationSection
			theme={theme}
			confirmQuitWhileBusy={settings.confirmQuitWhileBusy}
			setConfirmQuitWhileBusy={settings.setConfirmQuitWhileBusy}
		/>
	);
}

/** General's sections under the headings the tab draws, in display order. */
export const GENERAL_SECTION_GROUPS: readonly SettingsSectionGroup[] = [
	{
		label: 'You',
		sections: [
			{
				key: 'conductorProfile',
				settingIds: ['general-conductor-profile'],
				Component: ConductorProfileSection,
			},
			{
				key: 'primaryAgent',
				settingIds: ['general-primary-agent'],
				Component: PrimaryAgentSection,
			},
			{
				key: 'globalHotkey',
				settingIds: ['general-global-show-hotkey'],
				Component: GlobalHotkeySection,
			},
		],
	},
	{
		label: 'App',
		sections: [
			{ key: 'maestroCli', settingIds: ['general-maestro-cli'], Component: MaestroCliSection },
			{
				key: 'webInterface',
				settingIds: ['general-web-interface-auto-start'],
				Component: WebInterface,
			},
			{
				key: 'power',
				settingIds: ['general-power', 'general-display-sleep'],
				Component: PowerSection,
			},
			{
				key: 'quitConfirmation',
				settingIds: ['general-confirm-quit-while-busy'],
				Component: QuitConfirmation,
			},
		],
	},
	{
		label: 'Updates and data',
		sections: [
			{
				key: 'updates',
				settingIds: [
					'general-updates',
					'general-auto-install-updates',
					'general-beta-updates',
					'general-harness-rule-updates',
				],
				Component: UpdatesSection,
			},
			{
				key: 'privacy',
				settingIds: ['general-crash-reporting', 'general-user-journey'],
				Component: Privacy,
			},
			{
				key: 'storageLocation',
				settingIds: ['general-storage'],
				Component: StorageLocationSection,
			},
			{ key: 'logLevel', settingIds: ['general-log-level'], Component: LogLevel },
		],
	},
	{
		label: 'Extras',
		sections: [
			{
				key: 'defaultWorkingFolder',
				settingIds: ['general-default-working-folder'],
				Component: DefaultWorkingFolderSection,
			},
			{
				key: 'selfImproveLoop',
				settingIds: ['general-self-improve-loop'],
				Component: AutoOptimizeSection,
			},
			{
				key: 'discovery',
				settingIds: ['general-did-you-know', 'general-did-you-know-reset'],
				Component: Discovery,
			},
			{ key: 'applause', settingIds: ['general-applause'], Component: Applause },
		],
	},
];

export const GENERAL_SECTIONS: readonly SettingsSectionDef[] = GENERAL_SECTION_GROUPS.flatMap(
	(group) => group.sections
);
