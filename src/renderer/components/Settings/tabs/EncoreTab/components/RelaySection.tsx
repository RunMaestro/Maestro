import { Archive } from 'lucide-react';
import { useSettingsValues } from '../../../../../hooks/settings/useSettings';
import { NumberSettingRow, SectionCard } from '../../../primitives';
import { SettingsSectionHeading } from '../../../SettingsSectionHeading';
import type { SettingsSectionProps } from '../../../settingsSections';

/**
 * Maestro's own setting for the Relay plugin. The host owns the tabs Relay opens,
 * so it stays editable while the plugin is installed but turned off.
 */
export function RelaySection({ theme }: SettingsSectionProps) {
	const { relayArchiveHours, setRelayArchiveHours } = useSettingsValues();
	return (
		<div data-setting-id="general-relay-archive">
			<SettingsSectionHeading
				icon={Archive}
				description="Each Discord thread that Relay brings in gets its own tab. Maestro hides that tab once its task is marked done and the tab has been idle this long. Unread, starred, selected, queued or running tabs and drafts stay open. History and provider context are kept."
			>
				Hide finished Discord chats
			</SettingsSectionHeading>
			<SectionCard theme={theme}>
				<NumberSettingRow
					theme={theme}
					layout="stacked"
					label="Hours after the task is marked done (0 never hides)"
					min={0}
					max={8760}
					value={relayArchiveHours}
					onChange={setRelayArchiveHours}
				/>
			</SectionCard>
		</div>
	);
}
