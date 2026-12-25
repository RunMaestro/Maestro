import { useState } from 'react';
import { Wrench } from 'lucide-react';
import type { Theme } from '../../../../../types';
import { useSettingsStore } from '../../../../../stores/settingsStore';
import { notifyToast } from '../../../../../stores/notificationStore';
import { ipcErrorMessage } from '../../../../../utils/ipcErrorMessage';
import { SettingsSectionHeading } from '../../../SettingsSectionHeading';
import { SectionCard } from '../../DisplayTab/components/SectionCard';
import { ToggleSettingRow } from '../../DisplayTab/components/ToggleSettingRow';

/** The one Pianola permission that is a setting. Everything else is in its workspace. */
export function PianolaSection({ theme }: { theme: Theme }) {
	const [saving, setSaving] = useState(false);
	const enabled = useSettingsStore((s) => s.encoreFeatures.pianola);
	const autoFixEnabled = useSettingsStore((s) => s.pianolaAutoFixEnabled);
	const setAutoFixEnabled = useSettingsStore((s) => s.setPianolaAutoFixEnabled);

	return (
		<div data-setting-id="encore-pianola-auto-fix">
			<SettingsSectionHeading
				icon={Wrench}
				description="Only matters if you run task plans. Watching and answering agents does not use it."
			>
				Task plans
			</SettingsSectionHeading>
			<SectionCard theme={theme}>
				<ToggleSettingRow
					theme={theme}
					title="Allow automatic repairs"
					ariaLabel="Allow automatic repairs"
					description="When a planned task fails its check, Pianola may send up to three repair attempts. They can change files the agent can already change. Nothing is merged."
					checked={autoFixEnabled}
					disabled={saving || !enabled}
					onChange={(value) => {
						setSaving(true);
						void setAutoFixEnabled(value)
							.catch((error: unknown) =>
								notifyToast({
									color: 'red',
									title: 'Pianola',
									message: `Could not save repair permission: ${ipcErrorMessage(error)}`,
								})
							)
							.finally(() => setSaving(false));
					}}
					clickableRow
				/>
			</SectionCard>
		</div>
	);
}
