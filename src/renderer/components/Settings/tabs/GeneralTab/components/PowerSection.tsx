import { Battery } from 'lucide-react';
import { isLinux } from '../../../../../../shared/platformDetection';
import { useSettingsValues } from '../../../../../hooks/settings/useSettings';
import { isMacOSPlatform } from '../../../../../utils/platformUtils';
import { SettingsSectionHeading } from '../../../SettingsSectionHeading';
import { SectionCard, ToggleSettingRow } from '../../../primitives';
import type { SettingsSectionProps } from '../../../settingsSections';

export function PowerSection({ theme }: SettingsSectionProps) {
	const {
		preventSleepEnabled,
		setPreventSleepEnabled,
		preventDisplaySleepEnabled,
		setPreventDisplaySleepEnabled,
		encoreFeatures,
	} = useSettingsValues();
	const maestroCueEnabled = encoreFeatures?.maestroCue === true;

	return (
		<div data-setting-id="general-power">
			<SettingsSectionHeading icon={Battery}>Power</SettingsSectionHeading>
			<SectionCard theme={theme}>
				<ToggleSettingRow
					theme={theme}
					title="Prevent sleep while working"
					titleClassName="font-medium"
					description={
						maestroCueEnabled
							? 'Keeps your computer awake when AI agents are busy, Auto Run is active, or Cue pipelines are scheduled'
							: 'Keeps your computer awake when AI agents are busy or Auto Run is active'
					}
					checked={preventSleepEnabled}
					onChange={(value) => void setPreventSleepEnabled(value)}
					ariaLabel="Prevent sleep while working"
					clickableRow
				/>

				<div data-setting-id="general-display-sleep">
					<ToggleSettingRow
						theme={theme}
						title="Keep the display awake"
						titleClassName="font-medium"
						description="Also blocks the screen saver, the screen lock, and idle logout, so a long run stays on screen and you stay signed in"
						descriptionClassName="text-xs opacity-50 mt-0.5"
						checked={preventDisplaySleepEnabled}
						onChange={(value) => void setPreventDisplaySleepEnabled(value)}
						disabled={!preventSleepEnabled}
						ariaLabel="Keep the display awake"
						switchTitle={
							preventSleepEnabled ? undefined : 'Turn on "Prevent sleep while working" to use this'
						}
						clickableRow
						className={`pl-3 border-l ${preventSleepEnabled ? '' : 'opacity-50'}`}
					/>

					{isMacOSPlatform() && preventSleepEnabled && preventDisplaySleepEnabled && (
						<div
							className="text-xs p-2 rounded mt-2"
							style={{
								backgroundColor: theme.colors.warning + '15',
								color: theme.colors.warning,
							}}
						>
							Warning: macOS reads a lit display as you sitting at the machine, so routine
							housekeeping stays parked while agents work - Spotlight indexing, Photos analysis,
							XProtect scans, Time Machine thinning, and background updates. In exchange the session
							stays active: no screen saver, no lock screen, no idle logout.
						</div>
					)}
				</div>

				{isLinux() && (
					<div
						className="text-xs p-2 rounded"
						style={{
							backgroundColor: theme.colors.warning + '15',
							color: theme.colors.warning,
						}}
					>
						Note: May have limited support on some Linux desktop environments.
					</div>
				)}
			</SectionCard>
		</div>
	);
}
