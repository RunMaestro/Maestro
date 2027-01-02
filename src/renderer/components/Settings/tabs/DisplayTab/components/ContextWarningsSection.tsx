import { AlertTriangle } from 'lucide-react';
import { useSettingsValues } from '../../../../../hooks/settings/useSettings';
import { SettingsSectionHeading } from '../../../SettingsSectionHeading';
import { SectionCard, SliderSettingRow, ToggleSettingRow } from '../../../primitives';
import type { SettingsSectionProps } from '../../../settingsSections';
import { getRedThresholdUpdate, getYellowThresholdUpdate } from '../utils';

export function ContextWarningsSection({ theme }: SettingsSectionProps) {
	const { contextManagementSettings, updateContextManagementSettings } = useSettingsValues();
	const enabled = contextManagementSettings.contextWarningsEnabled;

	return (
		<div data-setting-id="display-context-warnings">
			<SettingsSectionHeading icon={AlertTriangle}>Context Window Warnings</SettingsSectionHeading>
			<SectionCard theme={theme}>
				<ToggleSettingRow
					theme={theme}
					data-setting-id="display-context-warnings-enabled"
					title={<span className="font-medium">Show context consumption warnings</span>}
					description="Display warning banners when context window usage reaches configurable thresholds"
					checked={enabled}
					onChange={(next) => updateContextManagementSettings({ contextWarningsEnabled: next })}
					clickableRow
				/>

				<div
					className="space-y-4 pt-3 border-t"
					style={{
						borderColor: theme.colors.border,
						opacity: enabled ? 1 : 0.4,
						pointerEvents: enabled ? 'auto' : 'none',
					}}
				>
					<SliderSettingRow
						theme={theme}
						layout="stacked"
						data-setting-id="display-context-warning-yellow"
						title={
							<>
								<div className="w-2.5 h-2.5 rounded-full" style={{ backgroundColor: '#eab308' }} />
								Yellow warning threshold
							</>
						}
						headerRight={
							<span
								className="text-xs font-mono px-2 py-0.5 rounded"
								style={{ backgroundColor: 'rgba(234, 179, 8, 0.2)', color: '#fde047' }}
							>
								{contextManagementSettings.contextWarningYellowThreshold}%
							</span>
						}
						min={0}
						max={100}
						step={5}
						value={contextManagementSettings.contextWarningYellowThreshold}
						onChange={(value) =>
							updateContextManagementSettings(
								getYellowThresholdUpdate(contextManagementSettings, value)
							)
						}
						accentColor="#eab308"
						disabled={!enabled}
					/>

					<SliderSettingRow
						theme={theme}
						layout="stacked"
						data-setting-id="display-context-warning-red"
						title={
							<>
								<div className="w-2.5 h-2.5 rounded-full" style={{ backgroundColor: '#ef4444' }} />
								Red warning threshold
							</>
						}
						headerRight={
							<span
								className="text-xs font-mono px-2 py-0.5 rounded"
								style={{ backgroundColor: 'rgba(239, 68, 68, 0.2)', color: '#fca5a5' }}
							>
								{contextManagementSettings.contextWarningRedThreshold}%
							</span>
						}
						min={0}
						max={100}
						step={5}
						value={contextManagementSettings.contextWarningRedThreshold}
						onChange={(value) =>
							updateContextManagementSettings(
								getRedThresholdUpdate(contextManagementSettings, value)
							)
						}
						accentColor="#ef4444"
						disabled={!enabled}
					/>
				</div>
			</SectionCard>
		</div>
	);
}
