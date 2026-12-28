import { Archive, Clock, History, Layers } from 'lucide-react';
import { useSettingsValues } from '../../../../../hooks/settings/useSettings';
import { SettingCheckbox } from '../../../../SettingCheckbox';
import { SettingsSectionHeading } from '../../../SettingsSectionHeading';
import { ChoiceSettingRow, NumberSettingRow, SectionCard } from '../../../primitives';
import type { SettingsSectionProps } from '../../../settingsSections';

export function HistorySection({ theme }: SettingsSectionProps) {
	const {
		defaultSaveToHistory,
		setDefaultSaveToHistory,
		synopsisDebounceSeconds,
		setSynopsisDebounceSeconds,
		groupCueEntries,
		setGroupCueEntries,
		relayArchiveHours,
		setRelayArchiveHours,
		encoreFeatures,
	} = useSettingsValues();
	const pluginsEnabled = encoreFeatures.plugins;
	const maestroCueEnabled = encoreFeatures.maestroCue;

	return (
		<>
			<div data-setting-id="general-history">
				<SettingCheckbox
					icon={History}
					sectionLabel="Default History Toggle"
					title='Enable "History" by default for new tabs'
					description='When enabled, new AI tabs will have the "History" toggle on by default, saving a synopsis after each completion'
					checked={defaultSaveToHistory}
					onChange={setDefaultSaveToHistory}
					theme={theme}
				/>

				{defaultSaveToHistory && (
					<div className="mt-3" data-setting-id="general-synopsis-debounce">
						<SettingsSectionHeading icon={Clock}>Synopsis Debounce</SettingsSectionHeading>
						<ChoiceSettingRow
							theme={theme}
							options={[
								{ value: 0, label: 'Off' },
								{ value: 15, label: '15s' },
								{ value: 30, label: '30s' },
								{ value: 60, label: '1 min' },
								{ value: 120, label: '2 min' },
							]}
							value={synopsisDebounceSeconds}
							onChange={setSynopsisDebounceSeconds}
							footer="Wait for the agent to be idle this long before generating a History synopsis. Rapid back-to-back completions are coalesced into a single synopsis once the conversation settles, and turns that did no real work (a plain question and answer with no tool use) are skipped entirely. Off generates a synopsis immediately after every completion."
						/>
					</div>
				)}

				{maestroCueEnabled && (
					<div className="mt-3" data-setting-id="general-group-cue-entries">
						<SettingCheckbox
							icon={Layers}
							sectionLabel="Group Cue History Entries"
							title="Collapse repeated Cue runs into one History row"
							description="A high-frequency trigger becomes a single row with its run count, the most recent run time, and a failure count. Expand the row to see the individual runs. Turn this off to list every Cue run separately."
							checked={groupCueEntries}
							onChange={setGroupCueEntries}
							theme={theme}
						/>
					</div>
				)}
			</div>
			{pluginsEnabled && (
				<div data-setting-id="general-relay-archive">
					<SettingsSectionHeading
						icon={Archive}
						description="Hide completed Relay conversations after inactivity. Unread, starred, selected, queued or running conversations and drafts stay open. History and provider context are kept."
					>
						Relay conversation archive
					</SettingsSectionHeading>
					<SectionCard theme={theme}>
						<NumberSettingRow
							theme={theme}
							layout="stacked"
							label="Hours after explicit task completion (0 disables)"
							min={0}
							max={8760}
							value={relayArchiveHours}
							onChange={setRelayArchiveHours}
						/>
					</SectionCard>
				</div>
			)}
		</>
	);
}
